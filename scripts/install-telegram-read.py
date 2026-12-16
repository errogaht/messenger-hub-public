#!/usr/bin/env python3
"""Install a pinned Hub extension into the EXISTING Telegram MCP distribution.

Content-addressed backups preserve prior module registration for rollback. This
copies code only, never session/auth state; service restart is a separate step.
"""
import hashlib
import argparse
from pathlib import Path

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--bridge', type=Path, default=Path.home() / '.hermes/mcp-servers/telegram-mcp')
parser.add_argument('--module', choices=('read', 'delete', 'channel'), default='read')
args = parser.parse_args()
source = root / f'bridges/telegram-hub-{args.module}.py'
target = args.bridge.resolve() / f'telegram_mcp/tools/hub_{args.module}.py'
registration = target.with_name('__init__.py')
backup = root / ('.private/hub061/bridge' if args.module == 'channel' else '.private/hub056-rollback/bridge' if args.module == 'delete' else '.private/hub043-rollback/bridge')
backup.mkdir(parents=True, exist_ok=True, mode=0o700)
if not registration.is_file():
    raise SystemExit('existing_telegram_bridge_required')
for path in [target, registration]:
    if path.exists():
        data = path.read_bytes()
        saved = backup / (path.name + '.' + hashlib.sha256(data).hexdigest())
        if not saved.exists():
            saved.write_bytes(data)
            saved.chmod(0o600)
target.write_bytes(source.read_bytes())
line = ('from telegram_mcp.tools.hub_channel import hub_channel_manage' if args.module == 'channel'
        else 'from telegram_mcp.tools.hub_read import *' if args.module == 'read'
        else 'from telegram_mcp.tools.hub_delete import hub_exact_message_delete')
text = registration.read_text()
if line not in text.splitlines():
    registration.write_text(text.rstrip() + '\n\n# Hub Telegram integration, same runtime clients.\n' + line + '\n')
print(f'Pinned Telegram {args.module} bridge installed; existing runtime/session ownership retained.')
