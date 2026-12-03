# Engine Internals

## CASE-05: Patched JSON validation failure
- **Symptom**: After patching, `hooks.json` was invalid JSON.
- **Root cause**: awk `index()` text replacement could produce invalid JSON on a partial match, which is why a validate-and-restore-from-`.bak` dance existed at all.
- **Fix**: Structurally impossible now. `hooks.json` is `JSON.parse`d, mutated as an object, and re-serialized. The backup remains, but as the record of the pre-win-hooks state that CASE-16 repair reads, not as a rollback target.

