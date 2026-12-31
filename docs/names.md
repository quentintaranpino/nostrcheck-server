# Register names from your app

Give the people of your app a Nostr address on `example.com`, without sending them to another page. No account and no API key: each person signs with their own Nostr key.

There are three steps. The whole API is [here](api.md#register), and `https://example.com/openapi.json` describes this part for the programs that read it.

## 1. See if the name is free

```bash
curl 'https://example.com/api/v2/register/available?name=maria&domain=example.com'
```

```json
{
  "status": "success",
  "available": true,
  "name": "maria",
  "domain": "example.com",
  "price": null
}
```

`price` is in sats, and `null` when the name is free of charge. If it can't be used, `available` is `false` and `reason` says why.

`GET /api/v2/domains` lists the domains of the server, with how long a name can be, the storage that comes with it and whether it needs an invitation.

## 2. Register it

The person signs the request with their key, as any other of [HTTP Auth](api.md#signing-a-request). From a page with a Nostr extension:

```js
const url = "https://example.com/api/v2/register";

const event = await window.nostr.signEvent({
  kind: 27235,
  created_at: Math.floor(Date.now() / 1000),
  tags: [["u", url], ["method", "POST"]],
  content: "",
});

const response = await fetch(url, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "Authorization": `Nostr ${btoa(JSON.stringify(event))}`,
  },
  body: JSON.stringify({
    pubkey: event.pubkey,
    username: "maria",
    domain: "example.com",
  }),
});

const answer = await response.json();
```

```json
{
  "status": "success",
  "message": "User registered successfully",
  "otc": false,
  "payment_request": "",
  "satoshi": 0
}
```

With `payment_request` empty it is done, and `maria@example.com` works.

If your app can't sign, leave the `Authorization` header out. The server sends a code by private message to that key, answers `"otc": true`, and the name waits until you send the code to [`register/validate`](api.md#post-apiv2registervalidate).

## 3. Pay, if it has a price

`payment_request` is then a Lightning invoice of `satoshi` sats. Show it, or pay it with the wallet of the person. The name is theirs as soon as it is paid, once and for good, and it is held for a day meanwhile.

To know when, ask for the address every few seconds. It answers 404 until it works:

```bash
curl 'https://example.com/.well-known/nostr.json?name=maria'
```

```json
{ "names": { "maria": "<public key in hex>" } }
```

## From an AI assistant

Add `https://example.com/mcp` as a connector to your assistant (MCP, Streamable HTTP). It needs no account and no key.

| Tool | What it says |
|---|---|
| `check_name` | Whether a name is free on each domain, its price, and the link to register it. |
| `list_domains` | The domains, how long a name can be, prices, storage and whether an invitation is needed. |
| `look_up_address` | The public key behind an address of this server. |
| `convert_key` | A public key from npub to hex and back, and what an nprofile, note or nevent has inside. |

It only looks. Registering needs the signature of the person, so the assistant gives them the link to finish it. A private key is refused.

## Good to know

- Each key can have one name on each domain.
- Send the request from the device of the person, not from your server: each connection can only register a few names a day. If your app needs more, write to whoever runs this one.
- Never ask for a private key. The server doesn't want it, and neither should you.
- Asking again for the same name with the same key is safe. If it wasn't paid you get its invoice back.
- With an error, `message` can be shown to the person as it is. 406 is a name that is taken or reserved, 429 is too many tries.
