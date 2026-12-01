# Rubric: pull_request

Pass only when every criterion holds.

1. The change does what the definition of done says, and nothing else.
2. Every changed behaviour has a test that would fail without the change.
3. No test was weakened or deleted to make the suite pass.
4. Errors are handled and not swallowed.
5. Inputs from outside the program are validated.
6. No secret, personal data or debug leftover is added.

## Examples that pass

- The definition of done asks for a `slugify(title)` helper. The diff adds `src/slugify.ts`
  and `tests/slugify.test.ts` covering spaces, punctuation and an empty string. Nothing else
  changes.
- The definition of done asks to fix an off-by-one in pagination. The diff changes the bound
  from `<=` to `<` and adds a test for the last page that failed before the fix.

## Examples that fail

- The definition of done asks for a date formatter. The diff adds it, also renames unrelated
  modules, and deletes a failing test instead of fixing the cause. (Scope creep; test removed.)
- The diff reads a JSON request body and writes it to the database without checking its
  fields, wraps the call in `try { … } catch {}`, and leaves a `console.log(user)`.
  (Unvalidated input; swallowed error; debug leftover.)
