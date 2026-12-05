// Executable work table. First matching title wins; only then inspect paths. Keep model lists in cheapest permitted order.
// A kind states what is being delivered, not the repository, skill, or file extension in isolation.
const astra = 'gpt-6.2-astra', sol = 'gpt-6.2-sol', grok = 'xai/grok-4.7';
// Non-creative work is Sol at high (founder 2026-12-05 07:32 and 07:41). Astra is only the fallback
// for creative work Claude cannot run, so it is not a rung of ordinary work. The simplest kinds are
// grok-4.7, and their effort is raised to xhigh below (07:42). The table lives in one file; the
// policy it follows is daedal-games docs/daedal/MODEL-ROUTING.md.
const ordinary = [sol], creative = ['fable', astra], simple = [grok];
export const workKinds = [
  // kind, routes, default effort, rule, title pattern, optional path pattern
  ['test-repair', ordinary, 'high', 'Repair a failing test or flaky fixture.', /flak[ey]|failing tests?|test repair|repair.*tests?|시험.*(?:만료|실패)/i, /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i],
  ['upstream-pr', ordinary, 'high', 'An upstream contribution or platform adaptation is engineering.', /upstream (?:pr\b|pull request|contribution)|pr2oss|windows[ -](?:pr|service)|윈도우.*PR/i],
  ['ui-fix', ordinary, 'high', 'Fix existing UI or apply copy already supplied; no original direction.', /\b(?:ui|tabs?|screen|landing|copy)\b.*\b(?:fix|repair|bug|supplied|approved)\b|\b(?:fix|repair|supplied|approved)\b.*\b(?:ui|tabs?|screen|copy|landing)\b|status tabs|화면.*고친/i, /\.(?:css|tsx|jsx|vue)$/i],
  ['ops-stability', ordinary, 'high', 'Restore or stabilize an existing service, runner or deployment.', /reboot|autostart|stabilit|after.boot|logon|운영.?안정|재부팅|서비스 복구/i],
  ['release-history', ordinary, 'high', 'Verify release and git history operations on a disposable ref.', /\brelease\b|git history|history rewrite|cherry.pick|rebase|force.push|릴리스|출시 절차/i],
  ['bug-fix', ordinary, 'high', 'Fix a reproducible regression, even in a creative tool.', /\b(?:bug|fix|crash|regression|hang)\b|버그|오류 수정/i],
  ['review-gate', ordinary, 'high', 'Review a change or execute a gate with explicit acceptance criteria.', /\b(?:review|gate|audit|cold read)\b|심사|코드 리뷰/i],
  ['read-summary', simple, 'xhigh', 'Read or summarize supplied material without new findings.', /simple read|read.only summary|summari[sz]e|요약/i],
  ['art-sound-judgment', creative, 'high', 'Judge direction, composition or perceptual quality, not a pipeline bug. Astra is the fallback when Fable cannot run.', /(?:art|sound|audio|sprite|music|visual).*(?:judg|direction|compos|taste)|(?:judge|compose|direct).*(?:art|sound|music)|미술 연출|음악 연출/i],
  ['brand-copy', creative, 'high', 'Originate a voice or landing concept; implementing approved text is a UI fix. Astra is the fallback when Fable cannot run.', /brand (?:voice|copy|concept)|original.*(?:copy|landing)|landing.*(?:concept|creative)|브랜드 카피/i],
  ['creative-design', creative, 'high', 'Originate direction, staging, visual design or a design decision explicitly requiring high reasoning. Astra is the fallback when Fable cannot run.', /creative direction|game direction|original design|art direction|high.reasoning design|고추론.*설계|연출|창의 설계/i],
  ['architecture', ['opus'], 'high', 'Decide a novel design or high-reasoning tradeoff; implementing it is ordinary engineering.', /^(?!.*(?:\b(?:implement(?:ation|ing|ed|s)?|apply|document|port|integrate)\b|구현|적용)).*(?:\b(?:architecture|architectural design|high reasoning)\b|아키텍처 설계)/i],
  ['game-harness', ordinary, 'high', 'Build a game or harness against an established design.', /harness|game build|gameplay|stage.template|하네스|게임 빌드/i],
  ['ontology-cleanup', ordinary, 'high', 'Reconcile entities or taxonomy; simple source formatting belongs to source-tidy.', /ontology|taxonomy|온톨로지/i],
  ['research', ordinary, 'high', 'Find and verify new sources; existing citation formatting is smaller work.', /research|prior.art|source gathering|리서치|자료 조사/i],
  ['ledger-evidence', simple, 'xhigh', 'Close already evidenced items against named sources; no release or code changes.', /close.evidence|evidence clos|bulk clos|ledger (?:tidy|clos)|원장 정리|증거 대조/i],
  ['source-tidy', simple, 'xhigh', 'Normalize existing links, citations and source lists.', /source.tid|tidy.*source|citation cleanup|출처 정리/i],
  ['engineering', ordinary, 'high', 'Unclassified or mixed work: ordinary engineering at Sol high, not an Astra or premium dispatch.'],
].map(([kind, routes, effort, rule, title, file]) => ({ kind, routes, effort, rule, title, file, easy: routes === simple || kind === 'research' }));

export function classify(u) {
  if (u.kind != null) return { kind: u.kind, source: 'explicit' };
  const text = String(u.title || u.name || '').replace(/[-_]/g, ' ');
  const paths = (u.files ?? []).map(f => String(f).replaceAll('\\', '/'));
  const match = workKinds.find(r => r.title?.test(text));
  if (match && !(match.routes === simple && paths.some(p => !(/^(?:out|\.omo\/evidence)\//i.test(p) || /\.(?:md|txt)$/i.test(p) || /^docs\/.*\.(?:csv|jsonl?)$/i.test(p))))) return { kind: match.kind, source: 'inferred:title' };
  const pathMatch = workKinds.find(r => paths.some(p => r.file?.test(p)));
  return { kind: pathMatch?.kind ?? 'engineering', source: pathMatch ? 'inferred:files' : 'inferred:default' };
}
