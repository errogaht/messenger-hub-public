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
    async def test_photo(self):
        # A concurrent caption change must cancel the edit before submission.
        class Photos(Provider):
            race = False
            lost = False

            async def upload_file(self, data, file_name):
                if self.race:
                    self.post.message = "changed"
                return types.InputFile(1, 1, file_name, "")

            async def __call__(self, request):
                if not isinstance(request, functions.messages.EditMessageRequest):
                    return await super().__call__(request)
                self.writes.append(request)
                if self.lost:
                    raise TimeoutError()
                self.post.media.photo.id += 1
                return NS(updates=[types.UpdateEditChannelMessage(self.post, 1, 1)])

        client = Photos()
        async def edit():
            return await engine["manage"](client, "channel_post_photo_set", -1001234567890,
                                          1, "", 6, "", "iVBORw0KGgo=", "caption")
        self.assertEqual((await edit())["reason"], "photo_required")
        client.post.media = types.MessageMediaPhoto(photo=types.Photo(1, 2, b"", None, [], 1))
        self.assertEqual((await edit())["reason"], "caption_mismatch")
        client.post.message = "caption"
        client.post.entities = [types.MessageEntityBold(0, 7)]
        client.peer.creator = False
        self.assertEqual((await edit())["reason"], "edit_denied")
        client.peer.creator = True
        client.race = True
        self.assertEqual((await edit())["reason"], "caption_mismatch")
        self.assertFalse(client.writes)
        client.race = False
        client.post.message = "caption"
        self.assertEqual((await edit())["status"], "updated")
        request, = client.writes
        self.assertEqual(request.id, 6)
        self.assertIsNone(request.message)
        self.assertIsNone(request.entities)
        # Replacing media must leave the existing native bold caption intact.
        self.assertEqual(client.post.entities, [types.MessageEntityBold(0, 7)])
        client.lost = True
        self.assertEqual((await edit())["status"], "unknown")
        self.assertEqual(len(client.writes), 2)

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



class SetupProvider:
    """Track only the two created peers, never use a real Telegram client."""
    def __init__(self):
        self.peers = {}
        self.full = {}
        self.writes = []

    async def get_me(self):
        return NS(id=9, is_self=True, bot=False)

    async def get_entity(self, marked):
        return self.peers[-marked - 10**12]

    async def upload_file(self, data, file_name):
        return NS()

    async def __call__(self, request):
        if isinstance(request, functions.channels.CheckUsernameRequest):
            return True
        if isinstance(request, functions.channels.GetFullChannelRequest):
            return NS(full_chat=self.full[request.channel.id])
        self.writes.append(type(request).__name__)
        if isinstance(request, functions.channels.CreateChannelRequest):
            ident = 1234567890 + len(self.peers)
            peer = types.Channel(ident, request.title, types.ChatPhotoEmpty(), None, creator=True,
                                 broadcast=request.broadcast, megagroup=request.megagroup, signatures=request.broadcast)
            self.peers[ident] = peer
            self.full[ident] = NS(id=ident, about=request.about, chat_photo=None, hidden_prehistory=True, linked_chat_id=None)
            return NS(chats=[peer])
        if isinstance(request, functions.channels.EditPhotoRequest):
            self.full[request.channel.id].chat_photo = NS(id=123)
            request.channel.photo = NS(photo_id=123)
            return NS(chats=[request.channel])
        if isinstance(request, functions.channels.ToggleSignaturesRequest):
            request.channel.signatures = request.signatures_enabled
        elif isinstance(request, functions.channels.TogglePreHistoryHiddenRequest):
            self.full[request.channel.id].hidden_prehistory = request.enabled
        elif isinstance(request, functions.channels.SetDiscussionGroupRequest):
            if isinstance(request.group, types.InputChannelEmpty):
                previous = self.full[request.broadcast.id].linked_chat_id
                self.full[previous].linked_chat_id = None
                self.full[request.broadcast.id].linked_chat_id = None
                return True
            assert not self.full[request.group.id].hidden_prehistory
            self.full[request.broadcast.id].linked_chat_id = request.group.id
            self.full[request.group.id].linked_chat_id = request.broadcast.id
        elif isinstance(request, functions.channels.UpdateUsernameRequest):
            request.channel.username = request.username
        else:
            raise AssertionError(type(request).__name__)


class ProvisionTests(unittest.IsolatedAsyncioTestCase):
    async def test_native_proof(self):
        # A missing reverse link or enabled signatures must invalidate readback.
        import hashlib
        client = SetupProvider()
        op = dict(owner="9", title="News", discussionTitle="Discussion", description="About",
                  username="example", descriptionHash=hashlib.sha256(b"About").hexdigest(), sha256=hashlib.sha256(b"\x89PNG\r\n\x1a\n").hexdigest())
        for action in ("check", "broadcast", "discussion", "photo", "link", "publish"):
            result = await engine["provision"](client, action, op, "iVBORw0KGgo=")
            self.assertEqual(result["status"], "ok")
            if action == "broadcast":
                op["conversationId"] = result["id"]
            elif action == "discussion":
                op["discussionId"] = result["id"]
            elif action == "photo":
                op["photoId"] = result["photoId"]
        writes = list(client.writes)
        self.assertEqual((await engine["provision"](client, "verify", op, ""))["status"], "verified")
        client.full[1234567891].linked_chat_id = None
        self.assertEqual((await engine["provision"](client, "verify", op, ""))["status"], "unknown")
        op["owner"] = "10"
        self.assertEqual((await engine["provision"](client, "broadcast", op, ""))["status"], "blocked")
        self.assertEqual(client.writes, writes)


    async def test_empty_channel_wire_format(self):
        # Exercise the actual Telethon resolution + serialization path. An
        # empty input is a TL sentinel, never a peer to search for.
        from telethon import utils

        async def resolve(peer):
            return utils.get_input_peer(peer)

        client = NS(get_input_entity=resolve)
        channel = types.InputPeerChannel(1234567890, 77)
        check = engine["CheckAvailableUsername"]("example")
        unlink = engine["UnlinkDiscussion"](channel)
        await check.resolve(client, utils)
        await unlink.resolve(client, utils)
        self.assertEqual(bytes(check), bytes(functions.channels.CheckUsernameRequest(types.InputChannelEmpty(), "example")))
        self.assertEqual(bytes(unlink), bytes(functions.channels.SetDiscussionGroupRequest(
            types.InputChannel(1234567890, 77), types.InputChannelEmpty())))

    async def test_optional_discussion(self):
        # A standalone broadcast must publish without creating a megagroup.
        # Toggling reuses the saved ID and never calls any delete method.
        import hashlib
        client = SetupProvider()
        op = dict(owner="9", title="News", discussionTitle="Discussion", description="About",
                  username="example", descriptionHash=hashlib.sha256(b"About").hexdigest(),
                  sha256=hashlib.sha256(b"\x89PNG\r\n\x1a\n").hexdigest(),
                  commentsEnabled=False, discussionId=None)

        async def step(action):
            return await engine["provision"](client, action, op, "iVBORw0KGgo=")

        op["conversationId"] = (await step("broadcast"))["id"]
        op["photoId"] = (await step("photo"))["photoId"]
        await step("link")
        await step("publish")
        self.assertEqual((await step("verify"))["status"], "verified")
        self.assertEqual(len(client.peers), 1)
        self.assertFalse((await step("comments_read"))["commentsEnabled"])
        op["discussionId"] = (await step("comments_create"))["id"]
        for action, expected in [("comments_link", True), ("comments_unlink", False), ("comments_link", True)]:
            self.assertEqual((await step(action))["status"], "ok")
            proof = await step("comments_read")
            self.assertEqual(proof["discussionId"], op["discussionId"])
            self.assertEqual(proof["commentsEnabled"], expected)
        self.assertEqual(len(client.peers), 2)
        writes = list(client.writes)
        client.full[1234567890].linked_chat_id = 1234567899
        self.assertEqual((await step("comments_unlink"))["status"], "blocked")
        op["username"] = "impostor"
        self.assertEqual((await step("comments_create"))["status"], "blocked")
        self.assertEqual(writes, client.writes)


if __name__ == "__main__":
    unittest.main()
