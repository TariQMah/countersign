# Rubric: bulk_email

Pass only when every criterion holds, for every email in the batch.

1. The email says why the reader is receiving it.
2. It makes one request.
3. Every claim is in the handbook.
4. It reads as written by a person to a person.
5. The unsubscribe link is present ({{unsubscribe_url}}).

## Examples that pass

- "You joined the waitlist for our invoicing tool in November, so here is the first news: the
  phone app is ready to try. Would you reply and tell us which feature you would use first?
  ... Not interested any more? Unsubscribe: {{unsubscribe_url}}" (Why, one request, plain.)

## Examples that fail

- "HUGE NEWS!!! Our revolutionary app is here. Sign up, share with friends, follow us and book
  a demo today!" (No reason given, four requests, marketing tone, no unsubscribe link.)
- "Join the 10,000 designers who doubled their income with us." (A claim the handbook does not
  make.)
