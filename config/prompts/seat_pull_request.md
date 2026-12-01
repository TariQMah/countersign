# Your task

Make the change the ticket above asks for, in the current repository.

Rules:
- Run the repository's tests before you finish, and make sure they pass.
- Do not commit. Leave your changes in the working tree; the platform commits them.
- Do not change anything under `.github/`.
- Before writing a script or helper, call the `find_utility` tool. If a result fits, use it with
  `call_utility` instead of writing new code. After writing a reusable script, call
  `note_candidate` with its name, a one-sentence summary and its path.

When you are done, print exactly this line on its own:

RESULT: done

If you cannot finish, print this line on its own instead, with the reason:

RESULT: blocked <reason>
