"""Fake native readback and write checks for Telegram broadcasts."""
import unittest
from pathlib import Path
from types import SimpleNamespace as NS
from telethon import functions, types

source = Path(__file__).parents[1] / "bridges/telegram-hub-channel.py"
engine = {}
exec(compile(source.read_text().split("from telegram_mcp.runtime import")[0], str(source), "exec"), engine)


class Provider:
    def __init__(self):
        self.peer = types.Channel(1234567890, "Test", types.ChatPhotoEmpty(), None,
                                  broadcast=True, creator=True, username="example")
        self.post = types.Message(6, types.PeerChannel(self.peer.id), post=True, pinned=False)
        self.full = NS(id=self.peer.id, about="", chat_photo=None, pinned_msg_id=2)
        self.writes = []

    async def get_me(self):
        return NS(is_self=True, bot=False, id=1)

    async def get_entity(self, chat_id):
        return self.peer

    async def get_messages(self, channel, ids):
        return self.post

    async def upload_file(self, data, file_name):
        return NS()

    async def __call__(self, request):
        if isinstance(request, functions.channels.GetFullChannelRequest):
            return NS(full_chat=self.full)
        self.writes.append(request)
        if isinstance(request, functions.messages.UpdatePinnedMessageRequest):
            self.post.pinned = True
        elif isinstance(request, functions.messages.EditChatAboutRequest):
            self.full.about = request.about
        elif isinstance(request, functions.channels.EditPhotoRequest):
            self.full.chat_photo = NS(id=42)
            self.peer.photo = NS(photo_id=42)
        return NS(chats=[self.peer])


class Tests(unittest.IsolatedAsyncioTestCase):
    async def test_pin(self):
        # The second request sees the pin. No unpin or notification RPC is allowed.
        client = Provider()
        for _ in range(2):
            result = await engine["manage"](client, "channel_pin", -1001234567890, 1, "example", 6, "", "")
            self.assertEqual(result["status"], "verified")
        self.assertEqual(len(client.writes), 1)
        self.assertTrue(client.writes[0].silent)
        self.assertFalse(client.writes[0].unpin)

    async def test_denials(self):
        # Account, channel identity, post route and effective permissions fail closed.
        for change in ("account", "username", "broadcast", "post", "creator"):
            client = Provider()
            if change == "post":
                client.post.peer_id = types.PeerChannel(77)
            elif change != "account":
                setattr(client.peer, change, None)
            result = await engine["manage"](client, "channel_pin", -1001234567890,
                                           2 if change == "account" else 1, "example", 6, "", "")
            self.assertEqual(result["status"], "blocked")
            self.assertFalse(client.writes)

    async def test_profile_changes(self):
        # Successful avatar readback must match the photo returned by this RPC.
        client = Provider()
        for action in ("channel_set_description", "channel_set_avatar"):
            result = await engine["manage"](client, action, -1001234567890, 1, "example", 0, "Test", "iVBORw0KGgo=")
            self.assertEqual(result["status"], "verified")
        self.assertEqual(result["profile"]["description"], "Test")
        self.assertEqual(result["appliedPhotoId"], "42")


if __name__ == "__main__":
    unittest.main()
