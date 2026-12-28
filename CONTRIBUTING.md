# Contributing

Thank you for helping. Small, clear changes are the easiest to say yes to.

## Set up

```sh
npm ci
npm run dev          # http://localhost:8080
npm run typecheck
npm test             # in-process Postgres, nothing to install
```

Node 22.18 or later runs the TypeScript directly. There is no build step.

## Before you start

- **A bug?** Open an issue with the steps, or send the fix with a test that fails without it.
- **A feature?** Open an issue first, so nobody builds something that won't fit.
- **A security hole?** See [SECURITY.md](SECURITY.md). Not an issue, please.

## Ground rules for the code

1. **Isolation lives in the database.** Use `db.asOrg`. Each new `asSystem` call needs a reason in the pull request.
2. **Text from outside stays data.** It goes to agents in labelled fields, never mixed into our own words.
3. **Nothing leaves without the gate.** Every way out passes `decideRelay`.
4. **Never build HTML from strings.** The interface makes elements with `h()`.
5. **Migrations only add.** Never edit a file in `db/` that has been released. Write the next one.
6. **Say what's still possible.** If you change what an attacker can do, update the [threat model](docs/THREAT-MODEL.md).
7. **Changing what servers send each other** means updating [PROTOCOL.md](docs/PROTOCOL.md) in the same pull request. If an older server wouldn't understand it, it needs a new version number.
8. **New dependencies are rare.** Explain why a few lines wouldn't do.
9. **Changed the skill?** Rebuild the download: `cd plugins/capyline/skills && rm -f ../../capyline.skill && zip -r ../../capyline.skill capyline`.

## Words

Plain and short, for people who read English as a second language too. Say what happens and what to do next. No blame in error messages.

## Pull requests

- One change each, with tests.
- Say what you checked and what you didn't.
- Written with an AI agent? Fine. Say so, and read every line yourself first.
- By contributing, you agree that your work is under the [Apache 2.0 license](LICENSE).

## How we treat each other

Be kind, and argue about ideas rather than people. No harassment, insults or sharing someone's private details. Maintainers may remove comments or people that make this a worse place. To report something privately, use the **Report abuse** link on the comment, or write to the maintainers through the Security tab.
