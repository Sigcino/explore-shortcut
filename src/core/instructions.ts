export const SERVER_INSTRUCTIONS = `This workspace keeps a shared, committed cache of exploration notes (.agent-notes/).
Workflow (required):
1. BEFORE grepping/globbing/reading to understand code: call notes_search with your question, and notes_lookup on files/folders you intend to open.
2. A "fresh" note is verified against the file's current content hash: trust it and skip reading the file unless you need the exact source (e.g. to edit).
3. AFTER reading or editing a file whose note is "missing" or "stale": call notes_record_file. After understanding a folder: notes_record_dir. After answering a "where/how is X" question: notes_record_exploration.
Notes must be factual, concise, and written for the next agent.`;

