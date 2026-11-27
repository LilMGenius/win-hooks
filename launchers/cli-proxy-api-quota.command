#!/bin/bash
set -uo pipefail

# Prints a table of each Claude account CPA holds, as cli-proxy-api-quota.cmd does: weekly limits
# left, which one blocks, when it resets and the reset tickets left. Read-only; never prints a token.
if [[ -z "${CLI_PROXY_API_HOME:-}" ]]; then
  echo "CLI_PROXY_API_HOME is not set. Run the bootstrap first."
  status=1
else
  node - "$CLI_PROXY_API_HOME/config.yaml" <<'EOF'
const fs = require('fs'), path = require('path'), os = require('os');
const cfg = fs.existsSync(process.argv[2]) ? fs.readFileSync(process.argv[2], 'utf8') : '';
let dir = (cfg.match(/^auth-dir:\s*"?([^"\n]+?)"?\s*$/m) || [, '~/.cli-proxy-api'])[1];
if (dir.startsWith('~')) dir = path.join(os.homedir(), dir.slice(1));
const local = (t) => t ? new Date(t).toLocaleString('sv').slice(5, 16) : '';
(async () => {
  const rows = [];
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    const a = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (a.type !== 'claude') continue;
    const row = { Account: a.email, CPA: a.disabled ? 'off' : 'on', 'Weekly left': '', 'Model left': '', Blocked: '', Resets: '', Tickets: '', 'Usable ticket': '' };
    try {
      const r = await fetch('https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1', { signal: AbortSignal.timeout(20000), headers: { Authorization: 'Bearer ' + a.access_token, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-cli/2.1.280 (external, cli)' } });
      if (!r.ok) { row['Weekly left'] = 'HTTP ' + r.status; row.Blocked = r.status === 401 ? 'login expired' : r.status === 403 ? 'no permission' : ''; rows.push(row); continue; }
      const j = await r.json(), limits = j.limits || [];
      const all = limits.find((l) => l.kind === 'weekly_all');
      if (all) { row['Weekly left'] = 100 - all.percent + '%'; row.Resets = local(all.resets_at); }
      row['Model left'] = [j.five_hour ? '5h ' + (100 - Math.round(j.five_hour.utilization)) + '%' : null, ...limits.filter((l) => l.scope?.model?.display_name).map((l) => l.scope.model.display_name + ' ' + (100 - l.percent) + '%')].filter(Boolean).join(', ');
      row.Blocked = limits.filter((l) => l.is_active && l.percent >= 100).map((l) => l.scope?.model?.display_name || 'all').join(', ');
      const g = j.cedar_ember?.grants || [];
      if (g.length) {
        row.Tickets = g.reduce((s, x) => s + x.resets_left, 0) + '/' + g.reduce((s, x) => s + x.resets_total, 0);
        row['Usable ticket'] = g.filter((x) => x.resets_left > 0).map((x) => x.type + ' until ' + local(x.ends_at)).join(', ');
      }
    } catch (e) { row['Weekly left'] = 'error'; row.Blocked = String(e.message).slice(0, 60); }
    rows.push(row);
  }
  console.table(rows);
  console.log('Left = 100% minus used; times are local.');
})();
EOF
  status=$?
fi

echo
read -r -p "Press Enter to close..." _
exit "$status"
