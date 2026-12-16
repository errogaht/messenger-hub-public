"""Manage individual broadcast properties through the existing Telethon session."""
import base64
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


async def manage(client, action, chat_id, expected_owner_id, expected_username, message_id, description, image):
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


from telegram_mcp.runtime import mcp, with_account, get_client, ToolAnnotations
from telegram_mcp.tools.hub_delete import authorized_key


@mcp.tool(annotations=ToolAnnotations(title="Hub Channel Management", destructiveHint=True, openWorldHint=True))
@with_account(readonly=False)
async def hub_channel_manage(action: str, chat_id: int, expected_owner_id: int, expected_username: str,
                             message_id: int, description: str, image: str, capability_key: str,
                             account: str = None) -> str:
    """Authenticated internal bridge. No arbitrary file paths or session selection from Hub clients."""
    if not authorized_key(capability_key):
        return json.dumps(blocked("not_authorized"))
    return json.dumps(await manage(get_client(account), action, chat_id, expected_owner_id,
                                   expected_username, message_id, description, image))
