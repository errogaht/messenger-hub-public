"""Exact private/group-message revocation using only the configured runtime client."""

import hmac
import json
import os
import re
import stat
from pathlib import Path

from telethon import functions, types, utils

MAX_MESSAGE_ID = 2 ** 31 - 1
MAX_PEER_ID = 2 ** 53 - 1


def authorized_key(supplied: str) -> bool:
    """The internal bridge is independently gated, even on a shared listener."""
    key = Path(os.getenv("MESSENGER_HUB_TELEGRAM_DELETE_KEY_FILE")
               or Path.home() / ".config/messenger-hub/telegram-message-delete.key")
    try:
        mode = key.lstat().st_mode
        if not stat.S_ISREG(mode) or mode & 0o077:
            return False
        expected = key.read_text().strip()
        return bool(re.fullmatch(r"[a-f0-9]{64}", expected)) and hmac.compare_digest(expected, supplied)
    except (OSError, TypeError, UnicodeError):
        return False


def valid_ids(chat_id: int, message_ids: list[int], owner_id: int) -> bool:
    return (type(chat_id) is int and 0 < abs(chat_id) <= MAX_PEER_ID
            and type(owner_id) is int and 0 < owner_id <= MAX_PEER_ID and owner_id != chat_id
            and 1 <= len(message_ids) <= 40
            and all(type(i) is int and 0 < i <= MAX_MESSAGE_ID for i in message_ids)
            and len(set(message_ids)) == len(message_ids))


async def lookup(client, chat_id, ids, peer=None):
    """Scope channel IDs natively; still verify global IDs in basic/private chats."""
    rows = await client.get_messages(peer, ids=ids)
    if len(rows) != len(ids):
        return None
    # Group service notifications share the same exact channel/global route
    # rules. They require delete-others rights below, never own-message fallback.
    allowed = (types.Message, types.MessageService) if peer is not None else (types.Message,)
    for expected, row in zip(ids, rows):
        if row is not None and (not isinstance(row, allowed)
                                or row.id != expected
                                or utils.get_peer_id(row.peer_id) != chat_id):
            return None
    return {expected: row is not None for expected, row in zip(ids, rows)}


def blocked(ids, reason):
    return {"state": "blocked", "reason": reason,
            "items": [{"messageId": str(i), "status": "unverified"} for i in ids]}


def group_peer(peer, chat_id):
    """Support basic groups/megagroups only, not broadcasts or migrated peers."""
    return (utils.get_peer_id(peer) == chat_id
            and ((isinstance(peer, types.Chat) and not peer.deactivated and not peer.migrated_to)
                 or (isinstance(peer, types.Channel) and peer.megagroup and not peer.broadcast))
            and not getattr(peer, 'left', False) and not getattr(peer, 'kicked', False))


async def group_rights(client, peer, owner_id):
    """Fresh Telegram membership/rights, never a cached Hub grant or send right.

    Own-message authorship is checked separately on live message rows. Ordinary
    members must not gain delete-others rights just because they can send, and
    partial administrators need Telegram's explicit delete_messages right.
    """
    permissions = await client.get_permissions(peer, 'me')
    participant = getattr(permissions, 'participant', None)
    member_types = (types.ChatParticipant, types.ChatParticipantAdmin, types.ChatParticipantCreator,
                    types.ChannelParticipant, types.ChannelParticipantSelf,
                    types.ChannelParticipantAdmin, types.ChannelParticipantCreator)
    restricted_member = (isinstance(participant, types.ChannelParticipantBanned)
                         and not participant.left and not participant.banned_rights.view_messages)
    if (not isinstance(participant, member_types) and not restricted_member
            or getattr(participant, 'user_id', None) != owner_id):
        raise ValueError('membership_unverified')
    return bool(getattr(permissions, 'is_creator', False) or getattr(permissions, 'delete_messages', False))


async def revoke_exact(client, chat_id, message_ids, expected_owner_id, apply, revoke_for_both):
    """Compare the live owner, peer and each message before any global-ID write."""
    if not valid_ids(chat_id, message_ids, expected_owner_id) or revoke_for_both is not True:
        return blocked([], "delete_input_invalid")
    try:
        owner = await client.get_me()
        if not isinstance(owner, types.User) or owner.id != expected_owner_id or owner.bot:
            return blocked(message_ids, "native_account_mismatch")
        peer = await client.get_entity(chat_id)
        is_group = chat_id < 0
        if is_group:
            if not group_peer(peer, chat_id):
                return blocked(message_ids, "delete_peer_not_group")
            try:
                can_delete_others = await group_rights(client, peer, expected_owner_id)
            except Exception:
                return blocked(message_ids, "delete_permissions_unavailable")
        elif not isinstance(peer, types.User) or peer.id != chat_id or peer.bot or peer.is_self:
            return blocked(message_ids, "delete_peer_not_private")
        lookup_peer = peer if is_group else None
        before = await lookup(client, chat_id, message_ids, lookup_peer)
        if before is None:
            return blocked(message_ids, "provider_route_mismatch")
        if is_group and apply and not can_delete_others:
            # Preflight every present message before any destructive request.
            # A mixed own/foreign batch fails closed; do not delete a subset.
            rows = await client.get_messages(lookup_peer, ids=message_ids)
            if len(rows) != len(message_ids):
                return blocked(message_ids, "delete_preflight_failed")
            for mid, row in zip(message_ids, rows):
                if before[mid] and (row is None or not isinstance(row, types.Message)
                                    or row.id != mid or utils.get_peer_id(row.peer_id) != chat_id
                                    or not row.out or not isinstance(row.from_id, types.PeerUser)
                                    or row.from_id.user_id != expected_owner_id):
                    return blocked(message_ids, "delete_permission_denied")
    except Exception:
        return blocked(message_ids, "delete_preflight_failed")

    if not apply:
        return {"state": "readback", **({"permissions":{"canDeleteOthers":can_delete_others}} if is_group else {}), "items": [
            {"messageId": str(i), "status": "present" if present else "absent"}
            for i, present in before.items()
        ]}

    pending = [i for i, present in before.items() if present]
    # Missing IDs are reported separately and are never passed to the native
    # destructive RPC. No pagination, retry, history clear or account fallback.
    accepted = False
    after = {}
    if pending:
        try:
            # Channel message IDs are local to their channel. Never issue the
            # global private/basic-group RPC for a supergroup's numeric IDs.
            if isinstance(peer, types.Channel):
                channel = await client.get_input_entity(peer)
                result = await client(functions.channels.DeleteMessagesRequest(channel=channel, id=pending))
            else:
                result = await client(functions.messages.DeleteMessagesRequest(id=pending, revoke=True))
            accepted = isinstance(result, types.messages.AffectedMessages)
        except Exception:
            pass
        try:
            after = await lookup(client, chat_id, pending, lookup_peer) or {}
        except Exception:
            pass
    items = []
    for i, present in before.items():
        if not present:
            status = "not_found"
        elif i not in after:
            status = "unverified"
        elif after[i]:
            status = "still_present"
        elif accepted:
            status = "deleted"
        else:
            status = "absent"
        items.append({"messageId": str(i), "status": status})
    return {"state": "completed" if all(x["status"] in ("deleted", "not_found") for x in items)
            else "unknown", "items": items}


# Tool registration owns no credentials or connections. The guard runs before
# account selection and the live session ID is compared before provider writes.
from telegram_mcp.runtime import mcp, with_account, get_client, ToolAnnotations


@mcp.tool(annotations=ToolAnnotations(title="Hub Exact Message Revocation", destructiveHint=True, openWorldHint=True))
@with_account(readonly=False)
async def hub_exact_message_delete(chat_id: int, message_ids: list[int], expected_owner_id: int,
                                   revoke_for_both: bool, apply: bool, capability_key: str,
                                   account: str = None) -> str:
    """Internal authenticated Hub operation for exact IDs in one private dialog/group."""
    if not authorized_key(capability_key):
        return json.dumps(blocked([], "not_authorized"))
    return json.dumps(await revoke_exact(get_client(account), chat_id, message_ids,
                                         expected_owner_id, apply, revoke_for_both))
