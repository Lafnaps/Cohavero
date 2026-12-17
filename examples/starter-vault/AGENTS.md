# Project Rules

Start by reading your charter `Entities/<role>.md`, your Handoff, and your memory index. Orchestration owns requirements, priorities, and acceptance. Specialist lanes own code, tests, and delivery.

Manual mode is enabled. A prior assignment or `nextStep` field does not authorize execution on its own. Stop takes priority. Do not replay a dispatch or installation with an unknown outcome. Do not modify another lane's session/profile/model/workdir. Keep one writer per shared file; coordinate overlapping edits before making changes.

Write results to Handoff and Memory, and store large machine artifacts in the instance work directory. Never put secrets, accounts, or tokens in project memory or Git. Publication and live service switches require owner approval.
