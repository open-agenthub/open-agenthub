# Searching skills by words

A search parses the text of every skill it compares, up to a millisecond each. That is unnoticed with 100
skills and takes seconds with 3,000 (#1099). The parsed text is now kept in the column `skills.search_vector`.

## Decisions

- **A column, not a better query.** `idx_skills_fts` finds the skills quickly, but ranking them parses each
  hit again, so a word that many skills have stayed slow.
- **A trigger writes the column, not the store.** During an update and after a rollback, an older version
  saves skills without knowing the column. With the store writing it, those skills would be found by their
  old text.
- **Not a generated column.** Adding one rewrites the table under an exclusive lock: seconds in which no
  session can read a skill. The column is added empty, which takes milliseconds.
- **Old skills are filled in the background**, 100 at a time, skipping rows somebody else holds. Every
  replica does it; they share the work. Until a skill is filled, a search parses it as before, so the hits
  are complete from the first start.
- **Optional.** The column has a schema script of its own. If the database user may not create triggers, or
  the table stays locked, the hub logs a warning, starts, and searches as before. The next start tries
  again. An administrator can also run the statements by hand.
- **The hub asks for the trigger at the start** instead of trusting that the script ran once. Without a working
  trigger the column would answer with old text, so it is not used.

**After switching the trigger off by hand:** skills changed meanwhile keep their old parsed text, and the hub cannot
see that. Switch the trigger on again, run `UPDATE skills SET search_vector = NULL;` and restart the hub. It fills the
column again, and searches are right from the `UPDATE` on.

`idx_skills_fts` stays for now. Nothing in the new query needs it, and without it a save would be faster, but an
older version would lose it after a rollback. It can go in a later release.

Times: `tests/SkillSearchProof`.
