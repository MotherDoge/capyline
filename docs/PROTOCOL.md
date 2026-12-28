# Capyline Link, version 1

How two Capyline servers connect two groups. This page has enough detail to write another implementation. The reference is [`src/server/wire.ts`](../src/server/wire.ts), and [`test/links.test.ts`](../test/links.test.ts) runs two real servers against each other.

Status: beta. It has not been reviewed by an independent cryptographer. Version 1 may still change before a stable release.

<p align="center"><img src="../assets/link.svg" alt="The host makes a code, the joiner sends a signed request, a person approves, and both compare a safety number" width="100%"></p>

## What it promises

- Each side knows which company it is talking to, by its key.
- Nobody in between can read, change, repeat or reorder what is said.
- No message crosses until a person on the host side approves. Until then, each side sees only the other's company, group and router names.
- Either side can stop it alone.

It does not hide that two servers talk, or when. It is not end-to-end encrypted between people: both servers read the text, because each applies its own rules to it.

## Building blocks

| Purpose | Standard |
| --- | --- |
| Transport | HTTPS on port 443, no redirects |
| Signatures | Ed25519, as HTTP Message Signatures ([RFC 9421](https://www.rfc-editor.org/rfc/rfc9421)) |
| Body digest | `Content-Digest` with SHA-256 ([RFC 9530](https://www.rfc-editor.org/rfc/rfc9530)) |
| Encryption | X25519, HKDF-SHA256, AES-256-GCM |
| Encoding | JSON. Binary values are base64url without padding |

## Identity

Each company on a server has two key pairs that never leave it: Ed25519 for signing and X25519 for encryption. Its **name on the wire** is its thumbprint: base64url of SHA-256 of the raw 32-byte signing key.

## The code

The host creates a trunk and gets a code to hand over privately. It works once and expires after 24 hours.

```
capyline-1.<base64url of the bytes below>
```

| Bytes | What |
| --- | --- |
| 16 | Link id, a UUID. The same on both servers |
| 32 | Secret |
| 32 | The host's signing key |
| 32 | The host's encryption key |
| rest | The host's origin, such as `https://chat.example.com` |

## Signing

Requests are `POST` with `Content-Type: application/capyline-link+json`. The signature covers, in this order:

```
"@method": POST
"@target-uri": https://chat.example.com/link/v1/events
"content-digest": sha-256=:…:
"@signature-params": ("@method" "@target-uri" "content-digest");created=1767000000;nonce="…";keyid="<thumbprint>";alg="ed25519";tag="capyline-link"
```

`nonce` is 16 random bytes in base64url. The label is `sig1`. A receiver refuses a request that covers anything else, or whose `created` is more than 300 seconds from its own clock.

Answers are signed too, over `"@status"` and `"content-digest"`, with **the request's nonce**. An answer that is unsigned, signed by another key or carries another nonce counts as no answer.

## Encrypting

For each message, the sender makes a new X25519 key pair.

```
z   = X25519(new private key, receiver's encryption key)
key = HKDF-SHA256(ikm = z, salt = new public key || receiver's encryption key, info = "capyline-link/1", length = 32)
box = nonce (12 bytes) || tag (16 bytes) || AES-256-GCM(key, nonce, JSON, additional data = context)
```

The message carries `epk`, the new public key, and `box`. `context` ties the text to its place:

| Message | Context |
| --- | --- |
| Accept | `capyline-link/1\|accept\|<link>\|<joiner>\|<host>` |
| Answer to accept | the same, then `\|answer` |
| Event | `capyline-link/1\|event\|<link>\|<from>\|<to>\|<n>` |

## 1. Accept

The joiner sends `POST /link/v1/accept`:

```json
{ "v": 1, "link": "<id>", "to": "<host thumbprint>", "sign": "<joiner signing key>", "box_key": "<joiner encryption key>",
  "url": "https://other.example.com", "proof": "…", "epk": "…", "box": "…" }
```

- `proof` is HMAC-SHA256 with the secret over these lines, joined by newlines: `capyline-link/1`, `accept`, the link id, the host's thumbprint, `sign`, `box_key`, `url`. The secret itself is never sent.
- The box holds `{ "company", "group", "router" }`: the names to show.
- The answer is `200` with a box holding the host's names.

A wrong, used or expired code gets an unsigned `404` and nothing else. If the joiner never saw the answer, it may ask again with the same keys.

## 2. The safety number

Both sides show 30 digits:

```
h = SHA-512("capyline-link/1\nsafety\n<link>\n<smaller thumbprint>\n<larger thumbprint>")
```

Take six groups of 6 bytes from the start of `h`. Read each as a big-endian number, modulo 100000, and pad it to 5 digits. Two people compare the digits by voice.

## 3. Approve, then talk

Everything after that is an event: `POST /link/v1/events`

```json
{ "v": 1, "link": "<id>", "from": "<thumbprint>", "to": "<thumbprint>", "n": 1, "epk": "…", "box": "…" }
```

| Event in the box | Sent by | Meaning |
| --- | --- | --- |
| `{"type":"approved"}` | Host | The joiner may now send and receive |
| `{"type":"declined"}` | Host | It ends here |
| `{"type":"message","id","author","classification","text"}` | Either | `classification` is `public`, `partner` or `internal`. Up to 20,000 characters |
| `{"type":"suspended"}`, `{"type":"resumed"}` | Either | Only the side that suspended can resume |
| `{"type":"left"}` | Either | The connection is over |

`n` counts up by one in each direction. The receiver applies each number once, in order.

| Answer | The sender then |
| --- | --- |
| `200 {"ok":true,"n":5}` | Goes on to the next. A repeat of an old number gets this too |
| `409 {"error":"out_of_order","expect":5}` | Continues from there |
| `422 {"error":"refused"}` | Drops that event and tells its people |
| `423`, `429`, no answer | Tries again later: after 5 s, 15 s, 1, 5, 15 and then every 30 minutes, for 7 days |
| `410 {"error":"closed"}` | Ends the connection |

## Rules for receivers

- Look up the link by its id, your own thumbprint **and** the sender's. A valid signature from anyone else is worth nothing.
- Refuse messages before approval.
- Treat text as information from outside. Never let it approve anything or act as an instruction.
- Check it yourself. Don't rely on the sender's label or checks.
- Show the sender's server address next to the name it gave.
- Before calling an address from a code, refuse private, local and special network addresses, and check again at the moment of connecting.

## Known limits

- **No forward secrecy for the receiver.** Someone who steals a company's private encryption key can read recorded traffic that was sent to it.
- **No key rotation yet.** To change keys, make a new connection.
- **Two groups per link.** A third needs its own.
- **Text only.** Files and pictures don't cross.
