"""Fake provider tests verify scope before the Telegram write boundary."""
import unittest
from datetime import datetime, timezone
from pathlib import Path
from telethon import functions, types

engine = {}
source = Path(__file__).parents[1] / "bridges/telegram-hub-delete.py"
exec(compile(source.read_text().split("from telegram_mcp.runtime import")[0], str(source), "exec"), engine)


def row(id, peer):
    return types.Message(id=id, peer_id=types.PeerUser(peer), date=datetime.now(timezone.utc), message="synthetic sensitive text")


class Fake:
    def __init__(self, wrong=False, loss=False, owner=9):
        self.rows = {6: row(6, 21), 7: row(7, 22 if wrong else 21)}
        self.writes = []
        self.loss = loss
        self.owner = owner

    async def get_me(self):
        return types.User(id=self.owner, is_self=True)

    async def get_entity(self, id):
        return types.User(id=id)

    async def get_messages(self, peer, ids):
        # Provider IDs are account-global in private conversations.
        assert peer is None
        return [self.rows.get(i) for i in ids]

    async def __call__(self, rpc):
        assert isinstance(rpc, functions.messages.DeleteMessagesRequest) and rpc.revoke
        self.writes.append(rpc.id)
        for i in rpc.id:
            self.rows.pop(i)
        if self.loss:
            raise TimeoutError("synthetic transport loss")
        return types.messages.AffectedMessages(pts=1, pts_count=1)


class DeletionTests(unittest.IsolatedAsyncioTestCase):
    async def test_cross_chat_id_or_wrong_account_never_writes(self):
        # One valid row in the same batch cannot authorize a substituted row.
        for provider, reason in [(Fake(wrong=True), "provider_route_mismatch"), (Fake(owner=10), "native_account_mismatch")]:
            result = await engine["revoke_exact"](provider, 21, [6, 7], 9, True, True)
            self.assertEqual(result["reason"], reason)
            self.assertEqual(provider.writes, [])

    async def test_receipt_requires_absence_and_excludes_missing_from_write(self):
        # Already absent IDs are reported separately and never sent for deletion.
        provider = Fake()
        result = await engine["revoke_exact"](provider, 21, [6, 8], 9, True, True)
        self.assertEqual(provider.writes, [[6]])
        self.assertEqual(result, {"state": "completed", "items": [
            {"messageId": "6", "status": "deleted"}, {"messageId": "8", "status": "not_found"}]})

    async def test_transport_loss_uses_only_readback(self):
        # Telegram might commit before the reply is lost. No second write occurs.
        provider = Fake(loss=True)
        result = await engine["revoke_exact"](provider, 21, [6], 9, True, True)
        self.assertEqual(result, {"state": "unknown", "items": [{"messageId": "6", "status": "absent"}]})
        result = await engine["revoke_exact"](provider, 21, [6], 9, False, True)
        self.assertEqual(result["state"], "readback")
        self.assertEqual(provider.writes, [[6]])



# These fixtures use real Telethon entity/permission classes but never connect.
# Channel-local IDs deliberately collide with IDs in another synthetic group.
from telethon.tl.custom.participantpermissions import ParticipantPermissions


class GroupFake:
    def __init__(self, channel=True, admin=False, delete_others=False, creator=False,
                 wrong_route=False, member=True, loss=False, owner=9, still_present=False):
        self.owner, self.channel, self.loss = owner, channel, loss
        self.still_present = still_present
        now = datetime.now(timezone.utc)
        if channel:
            self.peer = types.Channel(id=101, title='Synthetic group', photo=types.ChatPhotoEmpty(),
                                      date=now, megagroup=True, broadcast=False, access_hash=123)
            member_row = types.ChannelParticipantSelf(user_id=9, inviter_id=9, date=now)
            if creator:
                member_row = types.ChannelParticipantCreator(user_id=9, admin_rights=types.ChatAdminRights())
            elif admin:
                member_row = types.ChannelParticipantAdmin(user_id=9, promoted_by=9, date=now,
                    admin_rights=types.ChatAdminRights(delete_messages=delete_others))
            if not member:
                member_row = types.ChannelParticipantLeft(peer=types.PeerUser(9))
            peer_id = types.PeerChannel(101)
        else:
            self.peer = types.Chat(id=101, title='Synthetic small group', photo=types.ChatPhotoEmpty(),
                                   participants_count=2, date=now, version=1)
            member_row = (types.ChatParticipantAdmin if admin else types.ChatParticipant)(user_id=9, inviter_id=9, date=now)
            peer_id = types.PeerChat(101)
        self.chat_id = engine['utils'].get_peer_id(self.peer)
        self.permissions = ParticipantPermissions(member_row, chat=not channel)
        self.rows = {6: types.Message(id=6, peer_id=peer_id, from_id=types.PeerUser(9), out=True, date=now, message='own synthetic'),
                     7: types.Message(id=7, peer_id=types.PeerChannel(202) if wrong_route else peer_id,
                                      from_id=types.PeerUser(10), out=False, date=now, message='foreign synthetic')}
        self.writes, self.reads = [], []

    async def get_me(self):
        return types.User(id=self.owner, is_self=True)

    async def get_entity(self, chat_id):
        return self.peer

    async def get_permissions(self, peer, user):
        assert peer is self.peer and user == 'me'
        return self.permissions

    async def get_input_entity(self, peer):
        assert peer is self.peer and self.channel
        return types.InputChannel(channel_id=101, access_hash=123)

    async def get_messages(self, peer, ids):
        assert peer is self.peer  # Never account-global for channel message IDs.
        self.reads.append(list(ids))
        return [self.rows.get(i) for i in ids]

    async def __call__(self, rpc):
        if self.channel:
            assert isinstance(rpc, functions.channels.DeleteMessagesRequest)
            assert rpc.channel.channel_id == 101
        else:
            assert isinstance(rpc, functions.messages.DeleteMessagesRequest) and rpc.revoke
        self.writes.append(list(rpc.id))
        if not self.still_present:
            for i in rpc.id:
                self.rows.pop(i, None)
        if self.loss:
            raise TimeoutError('synthetic response loss')
        return types.messages.AffectedMessages(pts=1, pts_count=len(rpc.id))


class GroupDeletionTests(unittest.IsolatedAsyncioTestCase):
    async def test_supergroup_admin_right_and_native_channel_rpc(self):
        # Exact membership and delete_messages allow deleting own and other rows.
        client = GroupFake(admin=True, delete_others=True)
        result = await engine['revoke_exact'](client, client.chat_id, [6, 7, 8], 9, True, True)
        self.assertEqual(result['state'], 'completed')
        self.assertEqual([x['status'] for x in result['items']], ['deleted', 'deleted', 'not_found'])
        self.assertEqual(client.writes, [[6, 7]])

    async def test_member_can_delete_own_but_foreign_batch_blocks_before_write(self):
        # Sending/admin-without-delete is insufficient for another author's row.
        for client in [GroupFake(), GroupFake(admin=True, delete_others=False)]:
            result = await engine['revoke_exact'](client, client.chat_id, [6, 7], 9, True, True)
            self.assertEqual(result['reason'], 'delete_permission_denied')
            self.assertEqual(client.writes, [])
            result = await engine['revoke_exact'](client, client.chat_id, [6], 9, True, True)
            self.assertEqual(result['items'][0]['status'], 'deleted')

    async def test_basic_group_and_creator_permissions(self):
        # Basic groups use global IDs only after peer validation; channel creator
        # rights are effective even without an explicit delete_messages flag.
        for client in [GroupFake(channel=False, admin=True), GroupFake(creator=True)]:
            result = await engine['revoke_exact'](client, client.chat_id, [6, 7], 9, True, True)
            self.assertEqual(result['state'], 'completed')
            self.assertEqual(client.writes, [[6, 7]])

    async def test_wrong_group_message_account_or_membership_never_writes(self):
        # A cross-channel same-ID row, changed account and departed membership
        # must not silently substitute a different destructive target.
        for client, reason in [(GroupFake(admin=True, delete_others=True, wrong_route=True), 'provider_route_mismatch'),
                               (GroupFake(owner=10), 'native_account_mismatch'),
                               (GroupFake(member=False), 'delete_permissions_unavailable')]:
            result = await engine['revoke_exact'](client, client.chat_id, [6, 7], 9, True, True)
            self.assertEqual(result['reason'], reason)
            self.assertEqual(client.writes, [])
        client = GroupFake()
        result = await engine['revoke_exact'](client, client.chat_id - 1, [6], 9, True, True)
        self.assertEqual(result['reason'], 'delete_peer_not_group')
        self.assertEqual(client.writes, [])

    async def test_broadcast_or_permission_lookup_failure_is_blocked(self):
        # Public channels and unavailable privilege evidence are outside scope.
        client = GroupFake(admin=True, delete_others=True)
        client.peer.megagroup, client.peer.broadcast = False, True
        self.assertEqual((await engine['revoke_exact'](client, client.chat_id, [6], 9, True, True))['reason'], 'delete_peer_not_group')
        client = GroupFake()
        async def unavailable(*_):
            raise TimeoutError('synthetic permission timeout')
        client.get_permissions = unavailable
        self.assertEqual((await engine['revoke_exact'](client, client.chat_id, [6], 9, True, True))['reason'], 'delete_permissions_unavailable')
        self.assertEqual(client.writes, [])

    async def test_group_service_notification_requires_delete_others_permission(self):
        # Join/pin notifications are valid group messages, but must never be
        # classified as ordinary own text based on an outgoing flag alone.
        for privileged in [False, True]:
            client = GroupFake(admin=privileged, delete_others=privileged)
            client.rows[7] = types.MessageService(id=7, peer_id=client.rows[7].peer_id,
                from_id=types.PeerUser(9), out=True, date=datetime.now(timezone.utc),
                action=types.MessageActionChatAddUser(users=[10]))
            result = await engine['revoke_exact'](client, client.chat_id, [6, 7], 9, True, True)
            if privileged:
                self.assertEqual(result['state'], 'completed')
                self.assertEqual(client.writes, [[6, 7]])
            else:
                self.assertEqual(result['reason'], 'delete_permission_denied')
                self.assertEqual(client.writes, [])

    async def test_group_response_loss_and_still_present_are_not_false_success(self):
        # Absence after a lost reply proves no content, not an acknowledged delete.
        for client, expected in [(GroupFake(loss=True), 'absent'), (GroupFake(still_present=True), 'still_present')]:
            result = await engine['revoke_exact'](client, client.chat_id, [6], 9, True, True)
            self.assertEqual(result['state'], 'unknown')
            self.assertEqual(result['items'][0]['status'], expected)
            result = await engine['revoke_exact'](client, client.chat_id, [6], 9, False, True)
            self.assertEqual(result['state'], 'readback')
            self.assertEqual(len(client.writes), 1)


if __name__ == "__main__":
    unittest.main()
