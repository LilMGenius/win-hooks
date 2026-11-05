// agenv contribute: turn a finding into a draft and send it only when approved.
//   agenv contribute --adapter <id> | --profile <id>  --os <os> --operation <op> --kind gap|adapter-change
//     [--receipt <qa receipt.json> ...] [--summary "..."] [--revision <commit>]
//       routes the finding (a misconfiguration goes to agenv doctor), writes a redacted draft as a
//       pending item and prints its preview; nothing is sent.
//   agenv contribute --send <draft id> --approve <preview> [--head <branch>]   sends it with gh
//   agenv contribute --withdraw <draft id>                                     it is never sent
import { readFileSync } from 'node:fs';
import { whichAll } from '../adapters.mjs';
import { draftContribution, listDrafts, saveDraft, submitDraft, withdrawDraft, ContributeError } from '../contribute.mjs';
import { builtinRegistry, loadSupport } from '../inventory.mjs';
import { loadCatalog } from '../profiles/catalog.mjs';
import { run } from '../runtime.mjs';
import { EXIT } from '../schema.mjs';
import { UsageError } from './context.mjs';

// Sends through the person's own gh sign-in: an issue, or a draft pull request from a branch they
// The findings draftContribution routes (src/contribute.mjs).
const KINDS = ['gap', 'adapter-change', 'misconfiguration'];

// Sends through the person's own gh sign-in: an issue, or a draft pull request from a branch they
// pushed. agenv never pushes a branch or stores a token.
function ghSubmitter(m, head) {
  return async ({ target, kind, title, body }) => {
    const [gh] = await whichAll('gh', { env: m.env, platform: m.platform });
    if (!gh) throw new ContributeError('missing-gh', 'gh is not on PATH; install GitHub CLI and sign in with gh auth login');
    if (kind === 'pull-request' && !head) throw new ContributeError('missing-head', 'a pull request draft needs --head <branch> holding the change, pushed to your fork');
    const args = kind === 'issue' ? ['issue', 'create', '-R', target, '--title', title, '--body', body] : ['pr', 'create', '-R', target, '--draft', '--head', head, '--title', title, '--body', body];
    const r = await run({ executable: gh, args, env: m.env, timeoutMs: 120_000 });
    if (r.status !== 'satisfied') throw new ContributeError('send-failed', 'gh exited ' + (r.exit ?? r.error) + ': ' + r.stderr.text.slice(-300));
    return r.stdout.text.trim().split('\n').pop();
  };
}

export async function contribute(values, m) {
  try {
    if (values.withdraw) { const w = withdrawDraft(m.stateRoot, values.withdraw); return { status: 'changed', exitCode: EXIT.ok, draft: { id: w.id, state: w.state }, lines: [w.id + ' withdrawn; it will not be sent'] }; }
    if (values.send) {
      const r = await submitDraft(m.stateRoot, values.send, { approval: values.approve, submit: m.submit ?? ghSubmitter(m, values.head) });
      const code = { changed: EXIT.ok, satisfied: EXIT.ok, 'needs-consent': EXIT.userAction, conflict: EXIT.conflict }[r.status] ?? EXIT.failure;
      return { status: r.status, exitCode: code, ...r, lines: [r.status === 'changed' ? 'sent: ' + r.ref : r.reason] };
    }
    if (!values.os || !values.operation || !(values.adapter || values.profile)) throw new UsageError('name --adapter or --profile, --os and --operation');
    if (values.kind !== undefined && !KINDS.includes(values.kind)) throw new UsageError('--kind is one of ' + KINDS.join(', ') + ', not ' + values.kind);
    const registry = await builtinRegistry();
    const catalogIds = loadCatalog({ registry, support: loadSupport() }).map((e) => e.id);
    const receipts = (values.receipt ?? []).map((f) => {
      let r;
      try { r = JSON.parse(readFileSync(f, 'utf8')); } catch (e) { throw new UsageError('--receipt ' + f + ' is not a readable JSON receipt: ' + e.message); }
      // A QA receipt (scripts/qa.mjs) names its case, variant, tier and status; anything else would
      // reach the draft's evidence with fields missing.
      const missing = ['case', 'variant', 'tier', 'status'].filter((k) => typeof r?.[k] !== 'string' || !r[k]);
      if (missing.length) throw new UsageError('--receipt ' + f + ' is not a QA receipt: it has no ' + missing.join(', '));
      return r;
    });
    const finding = { kind: values.kind ?? 'gap', adapterId: values.adapter, profileId: values.profile, os: values.os, operation: values.operation, summary: values.summary, revision: values.revision, receipts };
    const draft = draftContribution(finding, { registry, catalogIds, home: m.home, existing: listDrafts(m.stateRoot) });
    if (draft.kind === 'doctor') return { status: 'satisfied', exitCode: EXIT.ok, route: draft, lines: [draft.reason] };
    const item = saveDraft(m.stateRoot, draft);
    if (item.refused) return { status: 'conflict', exitCode: EXIT.conflict, draft: { id: item.id, state: item.state }, lines: [item.id + ' was withdrawn; it will not be drafted again'] };
    // Drafting is the whole request and it is done; sending is a separate command with its own
    // approval, so a written draft exits 0 (the plan's contribution-preview journey).
    return { status: 'changed', exitCode: EXIT.ok, draft: { id: item.id, ...draft }, lines: [draft.kind + ' for ' + draft.target + ': ' + draft.title, '', draft.body, '', 'nothing was sent. To send it: agenv contribute --send ' + item.id + ' --approve ' + draft.preview + (draft.kind === 'pull-request' ? ' --head <your branch>' : '')] };
  } catch (e) {
    if (e instanceof ContributeError) return { status: 'failed', exitCode: e.exitCode, error: e.code, lines: [e.message] };
    throw e;
  }
}

