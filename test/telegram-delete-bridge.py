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


if __name__ == "__main__":
    unittest.main()
