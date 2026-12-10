---
description: Add this conversation's user-visible changes to the Recent changes modal
disable-model-invocation: true
---

Update the "Recent changes" modal with what changed in this conversation.

1. Read `client/src/components/recent-changes.tsx`. The `CHANGES` array is the list the modal shows: groups of `{ date: "YYYY-MM-DD", items: [...] }`, newest day first, each shown under a date heading.
2. Look back over this conversation and list the changes a user of the app would notice (new features, fixes, UI changes). Skip refactors, tooling, tests and anything they can't see. Merge small related changes into one entry.
3. Skip anything already in `CHANGES` (an earlier run of this command may have added it). If nothing new is left, say so and stop.
4. Add one string per change to the top of today's group's `items` (today's local date). If the first group isn't today, add a new `{ date, items }` group at the top of `CHANGES`. Write each the way the existing entries read: plain language, one sentence, says where in the app it is and what the user can now do. No file names, component names or code terms.
5. Don't edit or remove existing entries.
6. Reply with the entries you added.

$ARGUMENTS
