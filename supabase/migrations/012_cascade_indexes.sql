-- Index the FK columns that cascade from `courses`.
--
-- `attendance` and `notes` are keyed PRIMARY KEY (user_id, course_id). That composite index
-- leads with user_id, so it cannot serve a lookup BY course_id — and neither table had an index
-- on course_id alone. Every ON DELETE CASCADE from `courses` therefore sequentially scanned both
-- tables once per deleted row.
--
-- At the Term V → Term VI rollover that made the sync's reconcile DELETE (a whole term, ~2800
-- rows, against a term's worth of attendance) overrun the statement timeout. The error was
-- swallowed, so the sync reported success while production silently kept BOTH terms and last
-- term's courses stayed in the elective picker.
--
-- user_courses already had idx_user_courses_course, which is why picks cascaded away correctly
-- while attendance and notes did not.
CREATE INDEX IF NOT EXISTS idx_attendance_course ON attendance(course_id);
CREATE INDEX IF NOT EXISTS idx_notes_course      ON notes(course_id);
