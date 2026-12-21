"""Manage individual broadcast properties through the existing Telethon session."""
import base64
import hashlib
import hmac
import re
import stat
from pathlib import Path
from telethon import errors
import json
from telethon import functions, types, utils


def blocked(reason):
    return {"status": "blocked", "reason": reason}


async def snapshot(client, chat_id, username, message_id):
    """Fetch native objects afresh. A marked ID alone also matches megagroups."""
    channel = await client.get_entity(chat_id)
    if (not isinstance(channel, types.Channel) or not channel.broadcast or channel.megagroup
            or channel.left or utils.get_peer_id(channel) != chat_id
            or username and (channel.username or "").lower() != username.lstrip("@").lower()):
        raise ValueError("channel_mismatch")
    full = (await client(functions.channels.GetFullChannelRequest(channel))).full_chat
    if full.id != channel.id:
        raise ValueError("channel_mismatch")
    pinned = None
    if message_id:
        post = await client.get_messages(channel, ids=message_id)
        if (not isinstance(post, types.Message) or not post.post or post.id != message_id
                or utils.get_peer_id(post.peer_id) != chat_id):
            raise ValueError("post_mismatch")
        pinned = bool(post.pinned)
    rights = channel.admin_rights
    photo = getattr(full.chat_photo, "id", None)
    return channel, dict(conversationId=str(chat_id), username=channel.username, title=channel.title,
                         description=full.about or "", photoId=str(photo) if photo else None,
                         creator=bool(channel.creator), canChangeInfo=bool(channel.creator or rights and rights.change_info),
                         canPin=bool(channel.creator or rights and rights.edit_messages),
                         messageId=str(message_id) if message_id else None, pinned=pinned,
                         topPinnedId=str(full.pinned_msg_id) if full.pinned_msg_id else None)


async def replace_photo(client, peer, chat_id, mid, caption, image):
    """Edit only media. No send fallback, no caption or formatting rewrite."""
    def state(post):
        if (not isinstance(post, types.Message) or not post.post or post.id != mid
                or utils.get_peer_id(post.peer_id) != chat_id
                or not isinstance(post.media, types.MessageMediaPhoto)
                or not isinstance(post.media.photo, types.Photo)):
            raise ValueError("photo_required")
        if (post.message or "") != caption:
            raise ValueError("caption_mismatch")
        return (post.media.photo.id, [bytes(e) for e in post.entities or []],
                bool(post.media.spoiler), post.grouped_id, bool(post.invert_media))

    try:
        before = state(await client.get_messages(peer, ids=mid))
        data = base64.b64decode(image, validate=True)
        if len(data) > 5 * 1024 * 1024 or not data.startswith((b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff")):
            return blocked("image_invalid")
        uploaded = await client.upload_file(data, file_name="post.png" if data.startswith(b"\x89") else "post.jpg")
        # Telegram has no atomic caption precondition. Check again after upload.
        if state(await client.get_messages(peer, ids=mid)) != before:
            return blocked("post_changed")
        media = types.InputMediaUploadedPhoto(file=uploaded, spoiler=before[2])
        edit = functions.messages.EditMessageRequest(peer=peer, id=mid, media=media, invert_media=before[4])
    except ValueError as exc:
        return blocked(str(exc) if str(exc) in ("caption_mismatch", "photo_required") else "input_invalid")
    except Exception:
        return {"status": "failed", "reason": "preflight_failed"}

    try:
        response = await client(edit)
        after = state(await client.get_messages(peer, ids=mid))
        # Bind the fresh read to our edit update, not another admin's photo.
        for update in getattr(response, "updates", []):
            if (isinstance(update, types.UpdateEditChannelMessage) and update.message.id == mid
                    and after[0] != before[0] and after[1:] == before[1:] and state(update.message) == after):
                return {"status": "updated", "conversationId": str(chat_id), "messageId": str(mid)}
    except Exception:
        pass  # Lost response or conflicting readback must never trigger another edit.
    return {"status": "unknown"}


async def manage(client, action, chat_id, expected_owner_id, expected_username, message_id, description, image, expected_caption=None):
    """One conditional write, then independent readback. Never retry a lost RPC."""
    try:
        me = await client.get_me()
        if not me.is_self or me.bot or me.id != expected_owner_id:
            return blocked("account_mismatch")
        if not 0 <= message_id <= 2147483647:
            return blocked("post_invalid")
        peer, before = await snapshot(client, chat_id, expected_username, message_id)
    except ValueError as exc:
        return blocked(str(exc) if str(exc) in ("channel_mismatch", "post_mismatch") else "channel_unavailable")
    except Exception:
        return blocked("preflight_failed")
    if action == "channel_post_photo_set":
        if not message_id or not isinstance(expected_caption, str):
            return blocked("post_invalid")
        if not before["canPin"]:  # creator or broadcast edit_messages
            return blocked("edit_denied")
        return await replace_photo(client, peer, chat_id, message_id, expected_caption, image)
    if action == "channel_profile":
        return {"status": "verified", "profile": before}
    if action == "channel_pin":
        if not before["canPin"] or not message_id:
            return blocked("pin_denied")
        if before["pinned"]:
            return {"status": "verified", "profile": before}
        request = functions.messages.UpdatePinnedMessageRequest(peer=peer, id=message_id, silent=True)
    elif not before["canChangeInfo"]:
        return blocked("change_info_denied")
    elif action == "channel_set_description" and 0 < len(description) <= 255:
        if before["description"] == description:
            return {"status": "verified", "profile": before}
        request = functions.messages.EditChatAboutRequest(peer=peer, about=description)
    elif action == "channel_set_avatar":
        try:
            data = base64.b64decode(image, validate=True)
            if len(data) > 5 * 1024 * 1024 or not data.startswith((b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff")):
                return blocked("image_invalid")
            name = "avatar.png" if data.startswith(b"\x89PNG") else "avatar.jpg"
            uploaded = await client.upload_file(data, file_name=name)
            request = functions.channels.EditPhotoRequest(peer, types.InputChatUploadedPhoto(file=uploaded))
        except Exception:
            return blocked("upload_failed")
    else:
        return blocked("input_invalid")
    try:
        response = await client(request)
        _, after = await snapshot(client, chat_id, expected_username, message_id)
        result = {"status": "unknown", "profile": after}
        if action == "channel_set_avatar":
            # A concurrent admin may have changed the photo. Bind readback to
            # this RPC's own update rather than accepting any new photo ID.
            for chat in getattr(response, "chats", []):
                if isinstance(chat, types.Channel) and chat.id == peer.id:
                    photo = getattr(chat.photo, "photo_id", None)
                    if photo and str(photo) == after["photoId"]:
                        result.update(status="verified", appliedPhotoId=str(photo))
        elif action == "channel_pin" and after["pinned"]:
            result["status"] = "verified"
        elif action == "channel_set_description" and after["description"] == description:
            result["status"] = "verified"
        return result
    except Exception:
        return {"status": "unknown"}



async def owned(client, marked_id, title, broadcast):
    """Only revisit creator-owned peers returned by this operation."""
    peer = await client.get_entity(int(marked_id))
    if (not isinstance(peer, types.Channel) or not peer.creator or peer.left or
            str(utils.get_peer_id(peer)) != marked_id or (title is not None and peer.title != title) or
            bool(peer.broadcast) != broadcast or bool(peer.megagroup) == broadcast):
        raise ValueError("unexpected_peer")
    full = (await client(functions.channels.GetFullChannelRequest(peer))).full_chat
    if full.id != peer.id:
        raise ValueError("unexpected_full")
    return peer, full


class CheckAvailableUsername(functions.channels.CheckUsernameRequest):
    """Telethon's generic peer resolver cannot convert InputChannelEmpty."""
    def __init__(self, username):
        super().__init__(types.InputChannelEmpty(), username)

    async def resolve(self, client, utils):
        # The empty input is already the complete TL value for a new channel.
        return None


class UnlinkDiscussion(functions.channels.SetDiscussionGroupRequest):
    """Resolve the broadcast normally but retain the native empty group."""
    def __init__(self, channel):
        super().__init__(channel, types.InputChannelEmpty())

    async def resolve(self, client, utils):
        self.broadcast = utils.get_input_channel(await client.get_input_entity(self.broadcast))


async def comments(client, action, op, channel, info):
    """Treat the saved peer IDs as authority. An unexpected native link must
    never be detached, replaced or imported as the original discussion."""
    if (channel.username or "").lower() != op["username"]:
        return blocked("username_changed")
    group, discussion = None, None
    if op.get("discussionId"):
        group, discussion = await owned(client, op["discussionId"], None, False)
        if group.username or group.id == channel.id:
            return blocked("unexpected_discussion")
    enabled = bool(info.linked_chat_id)
    if enabled:
        if not group or info.linked_chat_id != group.id or discussion.linked_chat_id != channel.id:
            return blocked("link_conflict")
    elif discussion and discussion.linked_chat_id:
        return blocked("link_conflict")
    if action == "comments_read":
        return dict(status="verified", conversationId=op["conversationId"], username=op["username"],
                    discussionId=op.get("discussionId"), commentsEnabled=enabled)
    if action == "comments_create" and not group and not enabled:
        return await create_peer(client, op["discussionTitle"], "", False)
    if action == "comments_unlink" and enabled:
        # Empty group removes only this association, preserving every message.
        await client(UnlinkDiscussion(channel))
    elif action == "comments_link" and group and not enabled:
        if discussion.hidden_prehistory:
            await client(functions.channels.TogglePreHistoryHiddenRequest(group, enabled=False))
        await client(functions.channels.SetDiscussionGroupRequest(channel, group))
    else:
        return blocked("state_changed")
    return {"status": "ok"}


async def provision(client, action, op, image):
    """Create only on explicit stages. Verification uses fresh native reads only."""
    me = await client.get_me()
    if not me.is_self or me.bot or str(me.id) != op["owner"]:
        return blocked("account_mismatch")
    username = op["username"]
    if action == "check":
        try:
            available = await client(CheckAvailableUsername(username))
        except (errors.UsernameInvalidError, errors.UsernameOccupiedError, errors.UsernamePurchaseAvailableError):
            return blocked("username_unavailable")
        return {"status": "ok"} if available else blocked("username_unavailable")
    if action == "broadcast":
        return await create_peer(client, op["title"], op["description"], True)
    if action.startswith("comments_"):
        channel, info = await owned(client, op["conversationId"], None, True)
        return await comments(client, action, op, channel, info)
    channel, info = await owned(client, op["conversationId"], op["title"], True)
    if hashlib.sha256((info.about or "").encode()).hexdigest() != op["descriptionHash"]:
        return blocked("description_mismatch")
    if action == "discussion":
        if info.linked_chat_id or channel.username:
            return blocked("broadcast_changed")
        return await create_peer(client, op["discussionTitle"], "", False)
    group, discussion = None, None
    if op.get("discussionId"):
        group, discussion = await owned(client, op["discussionId"], op["discussionTitle"], False)
        if group.id == channel.id or group.username:
            return blocked("unexpected_discussion")
    elif op.get("commentsEnabled", True):
        return blocked("discussion_missing")
    if action == "photo":
        if getattr(info.chat_photo, "id", None):
            return blocked("avatar_changed")
        data = base64.b64decode(image, validate=True)
        if (len(data) > 5 * 1024 * 1024 or not data.startswith(b"\x89PNG\r\n\x1a\n")
                or hashlib.sha256(data).hexdigest() != op["sha256"]):
            return blocked("invalid_avatar")
        upload = await client.upload_file(data, file_name="avatar.png")
        result = await client(functions.channels.EditPhotoRequest(channel, types.InputChatUploadedPhoto(file=upload)))
        for chat in result.chats:
            if isinstance(chat, types.Channel) and chat.id == channel.id and getattr(chat.photo, "photo_id", None):
                return {"status": "ok", "photoId": str(chat.photo.photo_id)}
        return {"status": "unknown"}
    if str(getattr(info.chat_photo, "id", None)) != op["photoId"]:
        return blocked("avatar_mismatch")
    if action == "link":
        if info.linked_chat_id or (discussion and discussion.linked_chat_id) or channel.username:
            return blocked("link_conflict")
        if channel.signatures or channel.signature_profiles:
            await client(functions.channels.ToggleSignaturesRequest(channel, signatures_enabled=False, profiles_enabled=False))
        if not group:
            return {"status": "ok"}
        if discussion.hidden_prehistory:
            await client(functions.channels.TogglePreHistoryHiddenRequest(group, enabled=False))
        await client(functions.channels.SetDiscussionGroupRequest(channel, group))
        return {"status": "ok"}
    # Public visibility comes last, after checking both directions and the photo.
    proof = dict(conversationId=str(utils.get_peer_id(channel)), discussionId=str(utils.get_peer_id(group)) if group else None,
                 username=(channel.username or "").lower(), photoId=str(info.chat_photo.id),
                 broadcastLinked=bool(group and info.linked_chat_id == group.id),
                 discussionLinked=bool(discussion and discussion.linked_chat_id == channel.id),
                 signaturesOff=not channel.signatures and not channel.signature_profiles)
    if (not proof["signaturesOff"] or proof["broadcastLinked"] != proof["discussionLinked"]
            or (info.linked_chat_id and not proof["broadcastLinked"])
            or (discussion and discussion.linked_chat_id and not proof["discussionLinked"])
            or (action == "publish" and proof["broadcastLinked"] != op.get("commentsEnabled", True))):
        return {"status": "unknown"}
    if action == "publish" and not channel.username:
        await client(functions.channels.UpdateUsernameRequest(channel, username))
        return {"status": "ok"}
    if action == "verify" and proof["username"] == username:
        return {"status": "verified", **proof}
    return {"status": "unknown"}


async def create_peer(client, title, about, broadcast):
    """Never infer identity from search results after a lost create response."""
    result = await client(functions.channels.CreateChannelRequest(
        title=title, about=about, broadcast=broadcast, megagroup=not broadcast))
    peers = [p for p in result.chats if isinstance(p, types.Channel) and p.creator
             and p.title == title and bool(p.broadcast) == broadcast and bool(p.megagroup) != broadcast]
    if len(peers) != 1:
        return {"status": "unknown"}
    return {"status": "ok", "id": str(utils.get_peer_id(peers[0]))}


from telegram_mcp.runtime import mcp, with_account, get_client, ToolAnnotations
from telegram_mcp.tools.hub_delete import authorized_key


@mcp.tool(annotations=ToolAnnotations(title="Hub Channel Management", destructiveHint=True, openWorldHint=True))
@with_account(readonly=False)
async def hub_channel_manage(action: str, chat_id: int, expected_owner_id: int, expected_username: str,
                             message_id: int, description: str, image: str, capability_key: str,
                             account: str = None, expected_caption: str = None) -> str:
    """Authenticated internal bridge. No arbitrary file paths or session selection from Hub clients."""
    if not authorized_key(capability_key):
        return json.dumps(blocked("not_authorized"))
    return json.dumps(await manage(get_client(account), action, chat_id, expected_owner_id,
                                   expected_username, message_id, description, image, expected_caption))


@mcp.tool(annotations=ToolAnnotations(title="Hub Broadcast Provisioning", openWorldHint=True))
@with_account(readonly=False)
async def hub_channel_provision(action: str, operation: str, capability_key: str,
                                image: str = "", account: str = None) -> str:
    """Independent, disabled-by-default capability. No ambient management key."""
    key_file = Path.home() / ".config/messenger-hub/telegram-channel-create.key"
    try:
        mode = key_file.lstat().st_mode
        if not stat.S_ISREG(mode) or mode & 0o077:
            return json.dumps(blocked("creation_disabled"))
        expected = key_file.read_text().strip()
        if not re.fullmatch("[a-f0-9]{64}", expected) or not hmac.compare_digest(expected, capability_key):
            return json.dumps(blocked("creation_disabled"))
    except (OSError, UnicodeError, TypeError):
        return json.dumps(blocked("creation_disabled"))
    try:
        return json.dumps(await provision(get_client(account), action, json.loads(operation), image))
    except Exception:
        return json.dumps({"status": "unknown"})
