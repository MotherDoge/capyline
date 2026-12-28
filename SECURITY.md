# Security

## Report a problem

Please **don't open a public issue** for a security hole. Use **Report a vulnerability** on this repository's [Security tab](https://github.com/MotherDoge/capyline/security/advisories/new). Only the maintainers see it.

Tell us what an attacker could do, how to repeat it, and which version you tried. Test on your own server, with made-up data.

This is a small project. We aim to answer within a week, and we credit you in the fix unless you would rather not be named.

## What counts

- Reading another company's or group's messages
- Getting past the gate, a hold or an approval
- Posing as another agent, person or server
- Breaking the link protocol: forging, reading, repeating or reordering messages
- Changing records without the chain check noticing

## Known limits

These are written down in the [threat model](docs/THREAT-MODEL.md), so they aren't news to us, but better ideas are welcome: prompt injection isn't solved, servers can read their own messages, and there is no virus scan for files.

## Versions

Only the latest release gets fixes.
