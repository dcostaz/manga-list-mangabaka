# MangaBaka plugin: release notes

What changed in each release of the MangaBaka plugin for Manga List, for the people who use it.

## Unreleased

This version needs a Manga List newer than 1.5.0.

### Added

- MangaBaka can be a source for a title's latest chapter. It says how many chapters the series has, so Manga List shows a count, *138 chapters*, and not a chapter number.
- A title already linked to MangaUpdates can be found at MangaBaka by that link, whatever it is called there.
- A search can ask for some types of series first, so a novel doesn't crowd out the comic of the same name.

### Changed

- Linking a title to MangaBaka, and filling its details from there, need no MangaBaka account. Your library there still does.

### Fixed

- Refreshing a MangaBaka link asks MangaBaka. It could answer with what it had read up to a day earlier.
- A match's score no longer depends on spaces or punctuation: two titles that differ only in those, or in capitals, are the same title, an exact match. Two spellings that differed in their spaces scored lower.
