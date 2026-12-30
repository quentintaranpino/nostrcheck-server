# Payments

The server can charge for addresses, for files and for extra storage, over Lightning. It is off until you turn on Payments in Settings > Modules. Before that, connect a wallet and look at the prices: the defaults are not zero.

## Connecting a wallet

You need two things in Settings > Payments: a **Lightning address** of yours, where the money arrives, and a way for the server to know that an invoice was paid.

**Nostr Wallet Connect.** In your wallet make a new connection and paste its string. Alby Hub and others have it. Give it permission to make and look up invoices and nothing else: the server never sends money. The Lightning address has to be of the same wallet.

**LNbits.** Write its address and the *invoice key*, not the admin one.

Then set small prices and pay one yourself before you open it.

## Prices

| What | Setting | |
| --- | --- | --- |
| A name | Registration, at most and at least | The shortest name costs the maximum and the longest the minimum. Maximum 0 is free. |
| A file | Upload, at most | Grows with the size of the file, up to that. 0 is free. |
| Storage | Extra storage, in Settings > Files | Per GB and month. |

If you only want to charge for names, set the upload price to 0. It is 1,000 sats for the largest file until you change it.

Each domain can have its own prices. The wallet is one for all.

## Files that aren't paid

They are accepted and stay locked until somebody pays: opening one gives the invoice (`402`, as BUD-07 says). One payment opens it for everybody. If you turn off **Accept uploads before they are paid**, the invoice comes first and the file isn't kept.

## Balance

A user with an address can put money in their account and spend it on files and storage. It is off until you write a maximum in **Balance of a user, at most**.

Deposits can't be taken out again, and the page says so before paying. Keep the maximum low: it is other people's money and you answer for it.

You can add balance to somebody by hand from Dashboard > Users.

## Following it

Dashboard > Transactions has every invoice. One is credited once, even if the wallet tells the server twice. If the wallet doesn't answer, people are told to try later and nothing is lost.
