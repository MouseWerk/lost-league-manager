<div align="center">
  <img src="src/renderer/assets/logo.png" alt="Lost League Manager" width="80" />
  <h1>Lost League Manager</h1>
  <p>Save your League of Legends and Valorant logins once, then switch accounts in one click.</p>

  <a href="https://www.lostleague.com/">
    <img src="https://img.shields.io/badge/Website-lostleague.com-1F7F74?style=for-the-badge" alt="Official website">
  </a>
  <a href="https://github.com/MouseWerk/lost-league-manager/releases/latest">
    <img src="https://img.shields.io/github/v/release/MouseWerk/lost-league-manager?style=for-the-badge&color=1F7F74&label=Download" alt="Latest release">
  </a>
  <a href="https://github.com/MouseWerk/lost-league-manager/releases">
    <img src="https://img.shields.io/github/downloads/MouseWerk/lost-league-manager/total?style=for-the-badge&color=172234&label=Downloads" alt="Total downloads">
  </a>
  <a href="https://github.com/MouseWerk/lost-league-manager/actions/workflows/release.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/MouseWerk/lost-league-manager/release.yml?style=for-the-badge&label=Build" alt="Build status">
  </a>
  <img src="https://img.shields.io/badge/platform-Windows-172234?style=for-the-badge" alt="Windows">
  <a href="https://discord.gg/9YY6EdCkkD">
    <img src="https://img.shields.io/badge/Discord-Join%20the%20server-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Official Discord server">
  </a>
  <br><br>
  <a href="https://www.buymeacoffee.com/mousewerk">
    <img src="https://img.shields.io/badge/Buy%20me%20a%20coffee-ffdd00?style=for-the-badge&logo=buy-me-a-coffee&logoColor=black" alt="Buy me a coffee">
  </a>

  <br><br>
  <img src="docs/screenshot.png" alt="The account list with ranks, and the selected account's panel: Play and its tools on top, then tabs with both ranks, today's LP, the goal rank and rank history" width="760" />
</div>

---

## What it does

### Accounts
- **One-click login.** Pick an account and press Play: the app closes the client, starts the Riot
  Client and signs in for you. It ticks "Stay signed in", so later launches of that account sign in
  without typing (Settings > League client).
- **Quick add.** Type a Riot ID or paste an OP.GG link; rank, icon, server and label fill in. Or take
  the account that is signed into the client.
- **Ranks at a glance.** Every account shows its solo rank with the ranked emblem from the League
  client, LP and win rate. Ranks work without a Riot API key (League client, OP.GG, or the Riot API
  if you add a key).
- **Account panel.** Play and the account's tools stay on top; below them, tabs. Overview has both
  ranks, today's LP and games, a goal rank with the LP still to go, rank history and the wallet;
  Games, Collection and Notes have the rest. Open any game to see both teams, items, CS and damage,
  and a champion table with win rate, KDA and CS per minute.
- **Warnings.** Ranked decay ("Decays in 3 days"), a ranked restriction with the games left,
  accounts you have not played for a while, and the time left on a suspension ("Banned 1d 6h"),
  read from the Riot Client at sign-in or entered by hand.
- **Overview.** The week of all your accounts in one place: ranked games, win rate, LP and Blue
  Essence, a card per account with its rank, 30-day line and goal, a 30-day rank chart, and a list
  of everything that needs attention.
- **Season review.** Peak rank, the season's rank curve, most played champions and the longest win
  streak for each account; your record against each lane opponent.
- **Stays up to date.** Offers to add the account signed into the client, follows Riot ID changes,
  and shows each account's Blue Essence and RP from its last sign-in.
- **Find and sort.** Search by name, Riot ID or tag, filter by server or tag (Main, Duo, Smurf, ...),
  sort by rank, name, server, recently used or last played, or drag accounts into your own order.
  Select several accounts to tag, refresh, export or delete them together.
- **Collection.** Champions, skins and shards of each account, read at sign-in. Search for a skin
  and the list shows which accounts own it.
- **Safe storage.** Passwords are encrypted on your PC. An optional vault password locks the app,
  and backups are protected with a password you choose.

### Valorant
- **Game switch.** The top bar switches between League and Valorant; Play then starts Valorant on
  the chosen account.
- **Rank, wallet and store.** Rank with emblem, RR and peak, Valorant Points, Radianite and Kingdom
  Credits; the daily store and the Night Market in a Store tab, and the last games in a Games tab. Ranks come from the Valorant client,
  or from the HenrikDev API if you add a key.
- **Loadout.** Every owned skin; equip a skin, chroma or level, and save a set per agent that is
  equipped when you lock that agent (unofficial; uses Valorant's own servers).

### While you play
- **Live view.** Your rank, champion mastery and recent games from the running client.
- **Lobby check.** The ranks of your party, of your champion select where the game shows names,
  and of all ten players once the game starts, with one click to OP.GG multi-search. Ranked
  champion select keeps names hidden, as the game does. Each player also gets their last games:
  record, streak, KDA, CS and damage per minute, main role, last season's rank, and who queues
  together.
- **Picks and bans.** In champion select: the strongest champions of your lane that are still open,
  what beats your lane opponent, and ban suggestions.
- **Game summary.** During and after a game: the item gold lead as a chart, and your CS and vision
  at 10 and 20 minutes next to your own average and your lane opponent.
- **Queue from the app.** Open a lobby for any queue the client offers, choose your roles, find or
  stop a match, and play again.
- **Player notes.** Write a note about anyone you play with, and see how often you have played with
  or against them since. Only on your PC; players whose names the game hides stay hidden.
- **Today's session.** Games, record, LP and streak since midnight, with a break hint after two
  losses in a row.
- **Runes and items.** The OP.GG runes, items and skill order for your champion in champion
  select, and the summoner spells, set in the client with one click or automatically when you
  lock in, plus the
  matchup against an enemy pick and how well you go with your duo.
- **In-game overlay (beta).** On the loading screen and while you hold Tab: both teams with rank,
  win rate and tags such as One-trick or New on champ. In the game: your score, team gold and
  objectives, the gold lead as a chart, your 10 and 20 minute marks, the win rate of your matchup,
  timers for taken objectives, your build, and the item choices for every slot with their win and
  pick rate. Off until you switch it on.
- **Auto-accept** (at once, or after a delay so you can still decline), a random owned skin in
  champion select, appear offline, dodge, a notification when a match is found or it is your turn
  to ban or pick, and a Discord status with your rank and champion (never your name).

### Stat viewer and tools
- **Champion stats** at any level from Riot's data, including the exact attack speed growth.
- **Item gold value.** What an item's stats are worth in gold, ability haste and penetration
  included.
- **Player lookup.** Rank, last season, recent form and top champions of any player, and with a Riot
  API key the game they are in.
- **Fix the client.** Close every Riot process, restart a frozen client window (your lobby
  stays), clear a sign-in loop, repair game files, reconnect after a crash, check Vanguard, delete
  the lockfile, clear the Riot Client cache, change the client language.
- **Settings and keybinds.** Back up your game settings and restore them, also onto another account;
  lock them so every account plays with the same ones; reset them to the defaults.
- **Connection.** Ping to the game servers of each region, Riot's live server status, flush DNS.
- **Performance.** Game boost (high CPU priority and the dedicated graphics card) and the client's
  low spec mode.
- **Clean up.** See and delete old replays, screenshots, logs and crash reports; zip your logs for
  Riot support with passwords, tokens and account names taken out.
- **Loot cleanup.** Turn spare champion shards into Blue Essence and open capsules that need no key,
  with a preview first.

### The app
- Light and dark themes, or follow Windows. Interface size from 75% to 150%, and a Roomy layout
  with larger buttons and rows.
- A short setup on first start, automatic updates, tray menu and Windows jump list.

<div align="center">
  <img src="docs/screenshot2.png" alt="Live view with the ranks of both teams" width="380" />
  <img src="docs/screenshot-light.png" alt="The account list in the light theme" width="380" />
</div>

---

## Install

1. Download `Lost-League-Manager-Setup.exe` from the
   **[latest release](https://github.com/MouseWerk/lost-league-manager/releases/latest)**.
2. Run the installer and start **Lost League Manager**.
3. The setup checks your League install and adds your first account.

> **Windows SmartScreen warning?** Right-click the installer, choose Properties, tick **Unblock**,
> click Apply and run it again. The app is not code-signed; the source is all here.

> **During the login** the app types your login name and password into the Riot Client. Leave
> mouse and keyboard alone for those few seconds.

---

## Community and help

Questions, bug reports or ideas: join the **[official Discord server](https://discord.gg/9YY6EdCkkD)**
or open an issue here on GitHub. The website is **[lostleague.com](https://www.lostleague.com/)**.

Found a security problem? Please report it privately, see **[SECURITY.md](SECURITY.md)**. Want to
help with the code? Start with **[CONTRIBUTING.md](CONTRIBUTING.md)**.

---

## Build from source

```bash
git clone https://github.com/MouseWerk/lost-league-manager.git
cd lost-league-manager
npm install
npm start        # run the app
npm test         # unit and guard tests
npm run build    # build the installer
```

---

Lost League Manager is not endorsed by Riot Games and does not reflect the views or opinions of Riot
Games or anyone officially involved in producing or managing Riot Games properties. Riot Games and
all associated properties are trademarks or registered trademarks of Riot Games, Inc.
