# Decidio

Decidio is your organization's record of what was decided or approved, by whom, and whether it still holds. This plugin
lets your assistant (Claude, ChatGPT, Codex or Cursor) check that record whenever your organization's own rules or past
decisions could change the answer - spending and approval limits, vendors and contracts, expenses, accounting entries, people
processes, security and technology choices - even when you don't mention Decidio. It is not used for general knowledge,
personal matters, or your own employment.

## What it adds

- **The Decidio connector** (`https://mcp.decidioai.com/mcp`). You sign in to Decidio as yourself, so the assistant sees only
  the records you may see. Names and amounts reach the assistant as placeholders; the real values stay in Decidio.
- **The `decidio` skill**, which tells the assistant when to look: before answering or drafting work your organization's
  decisions could change, and before acting on a plan with amounts. It tells the assistant to apply what is in force, to say
  when a decision was replaced or retired, to cite record numbers, and never to guess a masked value.

No hooks and no programs: nothing from this plugin runs on your computer.

## Setup

1. Add the plugin:
   - **In the Claude app:** Customize › Plugins › Add › Add marketplace, enter `OmniTwin/decidio-plugins`, then add `decidio`.
     Your workspace admin can add it for everyone.
   - **In Claude Code:** `/plugin marketplace add OmniTwin/decidio-plugins`, then `claude plugin install decidio@decidio`.
   - **In Codex:** `codex plugin marketplace add OmniTwin/decidio-plugins`, then install `decidio` from the plugin list.
   - **In Cursor:** add `decidio` from the Cursor Marketplace, or Customize › From GitHub Repository with
     `OmniTwin/decidio-plugins`.
2. Open the Decidio connector and sign in with your Decidio account.

Ask a work question as you normally would; the assistant checks Decidio when it is relevant. For a person's approval before a
coding agent runs a destructive command, see the commands in this repository's README.

Examples:
- "Draft the journal entry for the new laptops" - the assistant checks your capitalization threshold first.
- "Can I approve this $48,000 vendor invoice?" - it checks the spending and approval limits in force, with who set them.
- "What did we decide about the analytics vendor's contract?" - it answers from the record and cites its number.

Support: support@decidioai.com - Privacy: https://decidioai.com/privacy/product - Terms: https://decidioai.com/terms/product -
License: MIT - Publisher: OmniTwin Technologies Inc.
