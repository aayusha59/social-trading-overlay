<div align="center">

# Social Trading Overlay

**Post pump.fun callouts and fomo theses without leaving your Axiom chart.**

[Install](#install) · [Use](#use) · [pump.fun and fomo compared](#pumpfun-and-fomo-compared) · [Troubleshooting](#troubleshooting) · [Privacy](#privacy)

</div>

https://github.com/user-attachments/assets/16019da7-1831-4f57-acf3-0d9d618255d0

<table>
  <tr>
    <td width="50%" valign="top"><img src="docs/pump.png" alt="The overlay on the pump.fun tab, with a callout and its live stats"></td>
    <td width="50%" valign="top"><img src="docs/fomo.png" alt="The overlay on the fomo tab, showing the latest thesis and its stats"></td>
  </tr>
  <tr>
    <td align="center">Call out a coin on pump.fun</td>
    <td align="center">Post a thesis on fomo</td>
  </tr>
</table>

A Chrome extension that adds a **Callout** button to every coin page on [axiom.trade](https://axiom.trade). Buy the coin, click the button, and post. You don't need to open the pump.fun or fomo app or website.

<img src="docs/on-axiom.png" alt="The overlay open on a real Axiom coin page, with the Callout button in the coin header">

I built it for myself, because the sooner a callout is up, the more people see it. It made me **$2,687** in pump.fun callout rewards in one month. Across me and my trading friends, it earned **more than $10,000** in one month.

<div align="center">
  <img src="https://github.com/user-attachments/assets/8448a97d-c4e8-4525-b36a-811240b44952" width="460" alt="pump.fun rewards page showing $2,687 earned all-time after 1 month">
</div>

## What you can do

- **Post in one place.** Switch between pump.fun and fomo with a tab. The overlay finds the coin from the page you're on.
- **Watch your stats live.** Likes and views refresh every 3 seconds while the overlay is open.
- **Compare your first and latest post.** Each one keeps its own text and stats.
- **Attach an image or a voice note** on pump.fun.
- **Keep your draft.** Close the overlay to check the chart, and your text is still there when you open it again.

## Install

1. Download the code with **Code > Download ZIP** and unzip it, or clone it:

   ```
   git clone https://github.com/aayusha59/social-trading-overlay.git
   ```

2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the `social-trading-overlay` folder.
4. Sign in to [pump.fun](https://pump.fun), [fomo.family](https://fomo.family), or both in the same Chrome profile.
5. Refresh any Axiom tab that was already open.

You need Chrome 120 or later. To update, replace the files, click **Reload** on the extension card, and refresh Axiom.

> [!TIP]
> Use the same wallet on Axiom, pump.fun, and fomo, so that your buys count on all three.

## Use

1. Open a coin on Axiom and click **Callout**, next to the megaphone in the coin header.
2. Pick **pump.fun** or **fomo**. The overlay remembers your choice.
3. Write your post.
4. Click the post button, or press <kbd>Ctrl</kbd> + <kbd>Enter</kbd>.

If you already posted on that coin, your next post goes up as an update. To close the overlay, press <kbd>Esc</kbd>, click the X, or click outside it.

### Voice notes

<img src="docs/voice.png" align="right" width="360" alt="Recording a voice note in the overlay">

1. On the pump.fun tab, click the microphone. Chrome asks for permission the first time.
2. Talk for up to 1:59, then click **Stop**.
3. Click **Play** to hear it, or the X to delete it.
4. Post it, with or without text.

The recording stays on the page until you post. pump.fun publishes a transcript with it.

<br clear="right">

## pump.fun and fomo compared

|                   | pump.fun                               | fomo                                               |
| ----------------- | -------------------------------------- | -------------------------------------------------- |
| **You post**      | A callout                              | A thesis on your trade                             |
| **You need**      | A pump.fun account                     | An open trade, or one you closed in the last 3 hours |
| **Text**          | 2,000 characters                       | 3,000 characters                                   |
| **Images**        | Up to 8 MB. Paste, drop, or pick a file. | Not supported by fomo                            |
| **Voice notes**   | Up to 1:59                             | Not supported by fomo                              |
| **Stats**         | Likes, views, reposts, quotes, replies | Likes, views, reposts, quotes                      |

The counter turns red past the text limit, but the overlay never cuts your text. The site decides whether to take the post.

## Troubleshooting

**The Callout button isn't next to the megaphone.** If Axiom doesn't show a megaphone, the button sits in the bottom right corner of the page.

**The overlay shows the wrong coin.** Open **Wrong coin? Paste the CA** and paste the coin's address.

**It says I'm not signed in.** Click the extension's icon in the Chrome toolbar. It shows your account on each site and a link to sign in. Click **Recheck** afterward.

**My callout doesn't show on pump.fun.** pump.fun hides a callout when the wallet you're signed in with there no longer holds the coin. A common cause is trading from a different wallet. To see what pump.fun has on record, open **Wrong coin? Paste the CA** and click **Why is my callout hidden?**

**fomo refused my thesis.** The overlay shows the reason, such as no trade on the coin or posting too fast.

## Privacy

- The extension uses the pump.fun and fomo sessions in your Chrome profile. It never sees or stores your passwords.
- It has no server and no analytics. It saves two settings on your computer: your last tab, and your **First** or **Latest** choice.
- To identify a coin, it sends the address from the page to pump.fun, DexScreener, GeckoTerminal, or Jupiter.
- It may open a pump.fun or fomo tab in the background when a site refuses a direct request. fomo sign-ins expire after about an hour, so it also opens fomo.family to renew yours, then closes that tab.

## How it works

There is no build step. Chrome runs the files in this repo as they are.

<details>
<summary><b>Requests to pump.fun</b></summary>

| Action               | Request                                                                     |
| -------------------- | --------------------------------------------------------------------------- |
| Get your account     | `GET /auth/my-profile`, then `GET /users/{address}` if the username is missing |
| Post a callout       | `POST /callout/create` with `{ coinMint, thesis, version: 2 }`              |
| Post an update       | `POST /callout/{id}/replies` with `{ content }`                             |
| Upload a voice note  | `POST /callout/media?kind=audio`, then `GET /callout/media/{id}` until it's ready |
| Read posts and stats | `GET /callout/{id}` and `GET /callout/{id}/replies?filter=AUTHOR_ONLY`      |

If pump.fun answers `409 DUPLICATE_CALLOUT`, the extension posts an update instead.

</details>

<details>
<summary><b>Requests to fomo</b></summary>

| Action               | Request                                                                |
| -------------------- | ---------------------------------------------------------------------- |
| Get your account     | `GET /v2/users/current`                                                |
| Find your trade      | `GET /trades?userId&tokenAddress&networkId`                            |
| Post a thesis        | `POST /trades/comment` with `{ tradeId, comment, visibility: "public" }` |
| Read your theses     | `GET /trades/{id}/comments`                                            |
| Read likes and views | `POST /engagement/thesisViewCounts`                                    |
| Read reposts         | `GET /trades/comment/{id}/reposts`                                     |

An open trade is used first, then the most recent closed one.

</details>

<details>
<summary><b>Why it changes the Origin header</b></summary>

pump.fun and fomo reject requests that come from `chrome-extension://`. The service worker adds `declarativeNetRequest` rules that set `Origin` and `Referer` to the site's own address. The rules apply only to the extension's own requests, not to your browsing.

</details>

<details>
<summary><b>Project layout</b></summary>

```
manifest.json
icons/            extension icons, pump.fun and fomo logos
popup/            toolbar popup
src/background/   service worker: sign-in, posting, stats, coin lookup
src/content/      Callout button, overlay, voice recorder, coin detection
src/shared/       constants, formatting, HTTP and messaging helpers
```

</details>

---

Not affiliated with Axiom, pump.fun, or fomo.
