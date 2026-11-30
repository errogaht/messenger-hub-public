"""Exact private-message revocation using only the configured runtime client."""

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
    return (type(chat_id) is int and 0 < chat_id <= MAX_PEER_ID
            and type(owner_id) is int and 0 < owner_id <= MAX_PEER_ID and owner_id != chat_id
            and 1 <= len(message_ids) <= 40
            and all(type(i) is int and 0 < i <= MAX_MESSAGE_ID for i in message_ids)
            and len(set(message_ids)) == len(message_ids))


async def lookup(client, chat_id, ids):
    """Telethon's individual-message fetch is account-global for private chats."""
    rows = await client.get_messages(None, ids=ids)
    if len(rows) != len(ids):
        return None
    for expected, row in zip(ids, rows):
        if row is not None and (not isinstance(row, types.Message)
                                or row.id != expected
                                or utils.get_peer_id(row.peer_id) != chat_id):
            return None
    return {expected: row is not None for expected, row in zip(ids, rows)}


def blocked(ids, reason):
    return {"state": "blocked", "reason": reason,
            "items": [{"messageId": str(i), "status": "unverified"} for i in ids]}


async def revoke_exact(client, chat_id, message_ids, expected_owner_id, apply, revoke_for_both):
    """Compare the live owner, peer and each message before any global-ID write."""
    if not valid_ids(chat_id, message_ids, expected_owner_id) or revoke_for_both is not True:
        return blocked([], "delete_input_invalid")
    try:
        owner = await client.get_me()
        if not isinstance(owner, types.User) or owner.id != expected_owner_id or owner.bot:
            return blocked(message_ids, "native_account_mismatch")
        peer = await client.get_entity(chat_id)
        if not isinstance(peer, types.User) or peer.id != chat_id or peer.bot or peer.is_self:
            return blocked(message_ids, "delete_peer_not_private")
        before = await lookup(client, chat_id, message_ids)
        if before is None:
            return blocked(message_ids, "provider_route_mismatch")
    except Exception:
        return blocked(message_ids, "delete_preflight_failed")

    if not apply:
        return {"state": "readback", "items": [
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
            result = await client(functions.messages.DeleteMessagesRequest(id=pending, revoke=True))
            accepted = isinstance(result, types.messages.AffectedMessages)
        except Exception:
            pass
        try:
            after = await lookup(client, chat_id, pending) or {}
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
    """Internal authenticated Hub operation for exact IDs in one private dialog."""
    if not authorized_key(capability_key):
        return json.dumps(blocked([], "not_authorized"))
    return json.dumps(await revoke_exact(get_client(account), chat_id, message_ids,
                                         expected_owner_id, apply, revoke_for_both))
