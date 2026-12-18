// @ts-check
// What changed in AniRoll: a changelog anyone can open ("What's new"), and a pop-up for returning
// visitors with everything they have not confirmed yet. The tab move of September 2026 also shows a
// small animation of the old tab bar turning into the new one (until the end of October 2026).
import { esc } from './store.js';
import { openDialog } from './a11y.js';
import { prefersReducedMotion } from './animations.js';
import { accountState, saveAccountState } from './accountstate.js';

// The version people see; scripts/release.sh counts it up (caches are busted by scripts/fingerprint.js)
export const RELEASE = '2.0.1.1';
const SEEN_KEY = 'aniroll_seen_changes';
// Set when a new browser was marked up to date by itself: the account's own answer replaces it
const AUTO_KEY = 'aniroll_seen_auto';
// Newest first. `id` sorts by date, then release (orderOf): a browser has seen everything up to the id it stored. More
// changes on the same day go into that day's entry (one entry per day); if that entry was already
// live, raise its id ('<date>.2', '.3', ...) and add the new items as { rev: N, text } with that N:
// people who confirmed the earlier release of the day get a pop-up with only the new items.
// Every unconfirmed entry pops up for returning visitors on each visit. `notice` is the pop-up for people who knew the
// app before, shown until `notifyUntil`; the changelog keeps every entry. An entry or item with `from` (a time with
// its offset) stays hidden until then: what is live already can be announced at a set time. A later release of the
// day counts (its id) only once one of its items shows.
const CHANGES = [
    {
        id: '2026-12-18.3',
        title: 'Watch Parties in step, airing alerts and a sharper Roll',
        items: [
            'In a <strong>Watch Party</strong> the player now follows the host: play, pause, seeking and speed. Late joiners jump to where the host is, and a small badge shows whether you are in step. Switch it off per device with <strong>Follow host</strong>.',
            'New <strong>Airing alerts</strong> (Settings, Lists): hear when an episode of a show on your Watching or Planning list is about to air or just aired, in your notifications and, if you allow it, as a browser notification while AniRoll is open.',
            '<strong>Roll</strong> can pick for the time you have (about 25, 50 or 100 minutes) or a mood, and titles you rolled recently stay out of the next rolls.',
            'A stream that never starts now ends in a clear error with <strong>Try again</strong>, and when an episode is not in Jellyfin you can pick another one right away.',
            'The landing page shows only airing shows under Trending, with tidy titles, and the extras sit in one compact row.',
            { rev: 2, text: 'New: <strong>try AniRoll without an account</strong>. Press <strong>Try the demo</strong> on the start page (or open <strong>aniroll.app/#/demo</strong>) and look around a made-up list with Calendar, Roll, Match and DNA. It is read-only: nothing is saved, no account is touched, and <strong>Exit demo</strong> clears everything it stored.' },
            { rev: 3, text: 'Shows in the <strong>demo</strong> now come with their banner, cast, studios, related shows and trailer, so a show\'s page looks like the real thing.' },
        ],
    },
    {
        id: '2026-12-15',
        title: 'Small fixes and touchups',
        items: [
            'The <strong>What\'s new</strong> pop-up has its own background again, and its text and button stay inside it.',
            'On the What\'s new page the version next to the title is readable again.',
            'In the calendar week, today stands out from the other days, also in dark mode, and the episode counts have room to breathe.',
        ],
    },
    {
        id: '2026-12-14',
        title: 'A new look: dock, tiles and softer motion',
        items: [
            'The tabs now sit in a <strong>floating dock</strong> at the bottom of the screen, on the computer and on the phone. The top bar keeps search, notifications and your account.',
            'Pages are made of flat, rounded tiles with bolder headlines. Cards, buttons and tabs settle with a small spring when you point at them or press them.',
            'Details and notifications open as floating windows that glide in from the side.',
            'Rows of shows and the page itself stretch a little when you scroll past their end, and spring back.',
            'The Watch Party and Compare buttons stay a quiet circle and widen to show their name, instead of blinking.',
            'Roll shows its pick in readable colours on every palette.',
        ],
    },
    {
        id: '2026-12-12',
        title: 'Discord helpers on the newest Go and Python',
        items: [
            'The helper for <strong>AniRoll for Discord</strong> on Linux and macOS is built with the newest Go release. It updates by itself.',
            'On Windows the helper for <strong>AniRoll for Discord</strong> now brings its Python up to date too, by itself, when updating by itself is on.',
        ],
    },
    {
        id: '2026-12-03',
        title: 'Notifications beside the page',
        items: [
            'The bell opens your notifications in a panel next to the page instead of a page of its own. It shows what is new first; <strong>Show earlier</strong> brings the rest, and more load as you scroll. The full page is one button away.',
            'Notification rows are smaller, so more of them fit at once.',
            'On a wider screen, details and notifications no longer grey out the page: it moves aside and stays usable, so you can open the next show without closing anything.',
            'Accepting or declining a follow request says so while AniList takes its time, and a request that never comes back gives up after a while instead of leaving the buttons grey.',
            'Profiles with many stats no longer run off the edge on phones.',
        ],
    },
    {
        id: '2026-12-01',
        title: 'Follow requests and finding people',
        items: [
            'AniList accounts can now approve who follows them. On such a profile AniRoll says <strong>Request to follow</strong>, shows <strong>Requested</strong> while you wait, and lets you withdraw it.',
            'Requests to you show up in your notifications, with <strong>Accept</strong> and <strong>Decline</strong>, and under <strong>Social → Friends → Requests</strong>, next to the ones you sent.',
            'The search finds <strong>people</strong> too: type the start of an AniList name and open the profile.',
            'Lists that only approved followers can see say so instead of looking empty, also when you try someone\'s Anime DNA on the start page.',
            'Live now and shared calendars also work for accounts that approve their followers.',
            'Links in posts show Japanese titles as they are written.',
        ],
    },
    {
        id: '2026-11-26.2',
        title: 'Come along stays come along',
        items: [
            'Watch Party: guests who chose <strong>Come along</strong> no longer drop out of the party when AniRoll\'s server is briefly unreachable, or when they come back more than an hour after the host switched shows.',
            { rev: 2, text: 'Styled subtitles with lines at the top and the bottom at once now both glide out of the way of the controls: the top ones down, the bottom ones up.' },
        ],
    },
    {
        id: '2026-11-25',
        title: 'OVAs and specials from your Jellyfin',
        items: [
            'An OVA or special that Jellyfin keeps under a show\'s <strong>Specials</strong> now plays in AniRoll and counts as there, like Seraph of the End\'s <em>Vampire Shahal</em> (episode 11 of the specials).',
        ],
    },
    {
        id: '2026-11-23',
        title: 'Voice actors show their height',
        items: [
            'A voice actor\'s page now shows their <strong>height</strong> in centimetres and feet, if AniList has one. Only a few people have one so far.',
        ],
    },
    {
        id: '2026-11-21.2',
        title: 'Refresh Jellyfin metadata from AniRoll',
        items: [
            'If you run your own Jellyfin server, you can now refresh its metadata from AniRoll: for the whole library under <strong>Settings → Jellyfin</strong>, and for one show in the player\'s episode list.',
            'When an episode is missing because Jellyfin only half read it in, the player offers <strong>Refresh in Jellyfin</strong> and starts the episode as soon as it is there.',
            { rev: 2, text: 'A show\'s page keeps the <strong>Episodes</strong> button when you have seen the newest episode, so a rewatch is still one click away.' },
        ],
    },
    {
        id: '2026-11-19',
        title: 'Security fixes',
        items: [
            'AniRoll now checks more carefully who may change what, and a shared connect link asks before it connects.',
        ],
    },
    {
        id: '2026-11-17',
        title: 'The picture stays with styled subtitles on',
        items: [
            'In some browsers on Windows, the picture went black once the player controls hid, while the styled subtitles kept showing. Styled subtitles are now drawn the way Firefox already drew them, and the picture stays.',
        ],
    },
    {
        id: '2026-11-12',
        title: 'Subtitles up top stay in view',
        items: [
            'When the player controls show, subtitles at the top of the picture now move <strong>down</strong> out of the way instead of up under the top bar. Lines at the bottom still move up.',
        ],
    },
    {
        id: '2026-11-11',
        title: 'Dual audio plays the track you picked',
        items: [
            'In shows with two audio tracks, the player sometimes said <strong>Japanese</strong> but played the English dub. It now always plays the track you picked.',
            { rev: 2, text: 'The helper for <strong>AniRoll for Discord</strong> on Linux and macOS is built with the newest Go release. It updates by itself.' },
        ],
    },
    {
        id: '2026-11-10.2',
        title: 'Spoilers the way AniList writes them now',
        items: [
            'Spoilers in posts and replies can now carry a <strong>label</strong>, like “Ending spoiler”. You see the label and decide whether to open it.',
            'A spoiler on its own line now sits in a <strong>clearly marked box</strong>, so you can tell where it starts and ends.',
            'A spoiler inside another spoiler no longer gives itself away early: the outer one opens first.',
            { rev: 2, text: '<strong>Roll again</strong> right after a pick no longer spins past the last cover into an empty window.' },
        ],
    },
    {
        id: '2026-11-09',
        title: 'Watch Party: forgot to leave? Take it back',
        items: [
            'Hosts can now <strong>remove a member</strong> from their Watch Party, for when someone forgot to leave. They can join again with the invite link.',
            'Did a party move your list while you weren\'t watching? AniRoll now offers to <strong>take it back</strong> on your next visit: per anime or all at once, back to how your list was before you joined, and the list activity the party posted for you is deleted. Posts your friends already replied to stay.',
            'You can take back a party\'s progress for at least 24 hours, from the toast or from the Watch Party page.',
        ],
    },
    {
        id: '2026-11-07',
        title: 'Discord on Chrome catches up',
        items: [
            '<strong>AniRoll for Discord</strong> 1.0.3 is now in the Chrome Web Store, so Chrome, Edge and Brave now show your helper version and its update state in <strong>Settings → Discord</strong> too. Chrome updates the extension by itself.',
        ],
    },
    {
        id: '2026-11-06',
        title: 'A steadier song finder',
        items: [
            '<strong>What\'s this song?</strong> in the player no longer trips over itself on slower devices when it finishes listening.',
            'On Windows, <strong>AniRoll for Discord</strong> now really keeps itself up to date when you let it. Once more by hand with the line from Settings → Discord, after that it updates by itself.',
            '<strong>Settings → Discord</strong> shows which versions of the extension and the helper you run, whether the helper keeps itself up to date, and when a new one is ready to start.',
        ],
    },
    {
        id: '2026-11-05',
        title: 'Subtitles glide again',
        items: [
            'In the player, subtitles move smoothly out of the way of <strong>Skip intro</strong> and <strong>Up next</strong> again, instead of jumping.',
            'The first visit loads a little faster: the styles are a third smaller on the way.',
        ],
    },
    {
        id: '2026-11-04.2',
        title: 'AniRoll now feels like it was made in one piece',
        items: [
            'Everything moves the same way now: what moves lands with a small bounce, surfaces glide, colours fade. A few speeds instead of dozens, so the app feels calmer and quicker at once.',
            'When something goes wrong, AniRoll says what happened and what you can do, in plain words. No error codes, no messages written for developers, and the same voice everywhere, Watch Parties included.',
            'AniRoll has a sound now: short marimba tones, recorded on a real instrument, when something is saved, when something goes wrong and when a roll lands. They only answer what you just did, never play over a video, and turn off in Settings → Appearance.',
            'Resting the pointer on a cover recolours the app only in My List, where you browse your own shows. Home and Season stay calm.',
            'And a lot left out: old styles nobody used are gone, so every page has less to load.',
        ],
    },
    {
        id: '2026-11-04',
        title: 'Discord helper on Python 3.15',
        items: [
            'The Windows helper for <strong>AniRoll for Discord</strong> now runs on Python 3.15. Settings → Discord shows the update: set it up again the same way.',
        ],
    },
    {
        id: '2026-11-03',
        title: 'Subtitles make room',
        items: [
            'When <strong>Skip intro</strong>, <strong>Skip credits</strong> or <strong>Up next</strong> shows up, subtitles that would sit under it move out of the way, to the left, or up when there is no room to the left. Styled subtitles too.',
        ],
    },
    {
        id: '2026-10-29.2',
        title: 'Ambient light, rebuilt',
        items: [
            'In the player, the light in the black bars now falls off like light on a wall: brightest at the picture, fading towards the edge of the screen, without stripes. It glides into each new scene instead of jumping.',
            { rev: 2, text: 'Styled subtitles stay in place when the player changes size, for example going full screen: they no longer come out too big and cut off at the bottom.' },
        ],
    },
    {
        id: '2026-10-27.3',
        title: 'Your Jellyfin in My List',
        items: [
            'The helper for <strong>AniRoll for Discord</strong> is built with current, patched versions of Python (Windows) and Go (Linux and macOS). On Linux and macOS it updates by itself; on Windows, Settings → Discord shows the update: set it up again the same way.',
            { rev: 2, text: 'With Jellyfin connected, My List marks the shows your Jellyfin has, keeps only those with <strong>On Jellyfin</strong> and sorts by <strong>Recently downloaded</strong>. It counts per season: the first season on disk does not make the second one count.' },
            { rev: 2, text: 'With On Jellyfin on, your list also shows what your Jellyfin has that is not on your list yet.' },
            { rev: 2, text: 'My List filters by <strong>tag</strong> too, next to the genres: the AniList tags your shows share.' },
            { rev: 3, text: 'Your Discord status always has a link to AniRoll now, on Home too, and while you roll, the member list says so.' },
        ],
    },
    {
        id: '2026-10-26.2',
        title: 'Covers that colour the app',
        items: [
            'Rest the pointer on a show\'s card and the whole app takes on its cover and colours for a moment. Move away and your own look comes back.',
            'Cards wear their cover\'s colour, so My List, Season and Home read as a mosaic of your shows.',
            'Recommendations that fit your taste really well are <strong>holo cards</strong>: the foil and the light follow your pointer.',
            'When Roll lands, the pick turns through a few shapes into its card and the app takes on its colours until you leave Roll.',
            'Scroll past your next episode on Home and its number flies up into the top bar. A click there marks the episode as watched.',
            'Big titles and numbers have softer, rounder letters.',
            'The Roll button in the side rail is a shape that changes when you point at it and turns while a roll runs.',
            'On a show, Watch Party leads the actions and Hide stays quiet until it is on. Its icon is back, and the score no longer breaks onto two lines.',
            { rev: 2, text: 'Round buttons stay round while they change shape: pressing one, or pointing at the episode in the top bar, no longer shows sharp corners for a moment.' },
        ],
    },
    {
        id: '2026-10-25.1',
        title: 'Followers and your 18+ settings',
        items: [
            'Under <strong>Friends</strong> you now also see your <strong>Followers</strong> and your <strong>Mutuals</strong>, and can remove someone from your followers.',
            'With <strong>18+ content</strong> on in your AniList settings, AniRoll follows them: Browse, Season and the search include 18+ as you set it there, and Browse can show only 18+ or none. Other people\'s 18+ posts in the feed follow your AniList setting too.',
            'Show pages give AniList\'s new <strong>Weighted Score</strong>, with the mean score next to it.',
            'Leaving a page or closing a box with a reply or post you haven\'t sent asks before it\'s lost.',
            'Private messages are gone from the feed and the notifications as well.',
            'Under <strong>Friends</strong>, a long name no longer pushes the match onto its own line, and there is more room below Following, Followers and Mutuals.',
            '<strong>What\'s this song?</strong> only shows up where your browser lets AniRoll hear the episode, so not on iPhone.',
            'Big styled subtitles no longer go missing when you watch away from home: the player waits for them longer.',
            'In Firefox, the player says once that styled subtitles may flicker there, and that a Chromium-based browser shows them smoothly.',
            '<strong>Test speed</strong> in the player\'s Quality menu shows what reaches your device from Jellyfin and what plays smoothly. Stuttering a lot? The player offers the test itself.',
            'The <strong>Previously on</strong> recap has its own menu for audio, subtitles and quality, and the episode after it follows what you pick there.',
            'The audio and subtitles you pick for a show are now kept with your account, so your other devices start with them too.',
            '<strong>Hide</strong> on a show\'s page keeps it out of Home, Roll, Season, Browse and the calendar. A search still finds it, dimmed. Settings → Lists → Hidden anime shows everything you hid, including what you marked Not interested, and brings it back.',
            'Watch Party: guests who chose <strong>Come along</strong> stay in the party when the host switches shows, even while they watch in another tab or the Jellyfin app.',
        ],
    },
    {
        id: '2026-10-24.2',
        title: 'Your Watch Party follows you to the next show',
        items: [
            { rev: 2, text: 'Joining a Watch Party, tick <strong>Come along when the host switches shows</strong> and you move with the party to every next show, without being asked each time.' },
            'Hosting a <strong>Watch Party</strong>? Start an episode of another show in the player and the party moves there by itself. Your guests are asked whether they come along, the invite link stays the same.',
            'In a Watch Party as a guest, your <strong>Discord status</strong> stays on even when AniRoll is in the background.',
        ],
    },
    {
        id: '2026-10-23.3',
        from: '2026-10-23T00:00:00+02:00',
        title: 'Your show in Discord, and a helper that updates itself',
        items: [
            { rev: 3, text: 'Specials and OVAs with a single episode now play when Jellyfin keeps them as a film.' },
            { rev: 2, from: '2026-10-23T08:00:00+02:00', text: 'Buffering again and again away from home? In Auto, the player now steps the quality down by itself and plays on from the same spot. Picking Auto again in the menu starts fresh.' },
            { rev: 2, from: '2026-10-23T08:00:00+02:00', text: 'Settings → Jellyfin takes your server\'s upload: away from home the player stays below it, and files whose bitrate jumps a lot (Blu-rays) are converted instead of stuttering.' },
            'While you watch, your <strong>Discord status</strong> says <strong>AniRoll:</strong> and the show, in the member list too. It needs the newest helper: Settings → Discord shows the update.',
            'AniRoll for Discord\'s helper can <strong>update itself</strong>. Turn it on when you set it up, or later with one line in the terminal; Settings → Discord shows both.',
        ],
    },
    {
        id: '2026-10-22.3',
        title: 'Live now, Undo, and double tap in the player',
        items: [
            { rev: 3, text: '<strong>Live now</strong> on Social shows who of the people you follow is watching what, right now. Only people who turn on <em>Show when I\'m watching</em> in Settings appear; it\'s off unless you do.' },
            { rev: 3, text: 'In the player on a phone, double tap left or right to skip 10 seconds back or forward, or the middle for fullscreen. Moving along the bar shows preview pictures when Jellyfin has them.' },
            { rev: 3, text: 'Removing a show from your list or deleting a post or reply happens at once, and <strong>Undo</strong> brings it back for a few seconds. No more “Are you sure?”.' },
            { rev: 3, text: 'Press <strong>?</strong> for the keyboard shortcuts, in the player too.' },
            { rev: 3, text: 'In the calendar, friends\' faces show in the month view too, and whether you share yours is visible only to people who follow you. Calendar files open cleanly in every calendar app, even with Japanese titles or emoji.' },
            { rev: 3, text: 'Your devices stay in step: a short hiccup can\'t overwrite what another device saved, and what you remove stays removed everywhere.' },
            { rev: 2, text: 'Shows with several seasons have a <strong>Watch order</strong>: by release and, where it differs, by story.' },
            'If AniList is down, AniRoll keeps working: shows open with their basics from TMDB, changes you make are kept and sent when AniList is back, and Jellyfin, Watch Parties and your seat keep working. Nothing is lost; everything catches up.',
        ],
    },
    {
        id: '2026-10-21.3',
        title: 'Watch Parties that change shows',
        items: [
            { rev: 3, text: 'When AniList doesn\'t answer, the start page now says so and offers <strong>Try again</strong> instead of showing empty cards.' },
            { rev: 3, text: 'Small design touches: calmer labels, headings that break more evenly, buttons that react faster on touch, and menus that no longer scroll the page behind them.' },
            { rev: 2, text: 'In Firefox, the edge of a side-scrolling row (like Continue Watching) no longer flickers or disappears while you move over the covers.' },
            'When the host switches a Watch Party to another show, members are now asked whether they come along. Say no and the new show stays off your list; the one you watched stays where you got to.',
            'The party page shows what the party watched earlier and with whom, and <strong>End & Post</strong> says who watched which show when the group changed.',
            'The <strong>Watch Party</strong> button on Home now picks from all your lists, like Switch anime: a show from Planning goes on Watching, a completed one becomes a rewatch.',
        ],
    },
    {
        id: '2026-10-20.4',
        title: 'What\'s this song? And your accounts',
        items: [
            { rev: 4, text: 'AniRoll for Discord on Windows: the helper is now set up with one line in PowerShell instead of a program to download, so Windows\' Smart App Control no longer blocks it: it runs on Python, which is signed by the Python Software Foundation, and Windows trusts that. Already have the old one? Settings → Discord shows the update.' },
            { rev: 3, text: 'New in the player: <strong>Songs</strong> in the settings menu lists the episode\'s opening and ending, and the player names them as they start. <strong>What\'s this song?</strong> listens for a few seconds and tells you what is playing, with links to Shazam, Spotify and YouTube Music. Only a fingerprint of the sound goes out, through AniRoll, never the sound itself.' },
            { rev: 2, text: '<strong>Add account</strong> now opens AniList in a small window and AniRoll stays where you are. Shows the account you already have? Sign out in that window and sign in with the other one. The note about it stays until you close it.' },
            'Several AniList accounts in one browser: switch between them from the profile menu, or add one in <strong>Settings → Account</strong>. Each keeps its own settings and Jellyfin connection.',
            '<strong>Delete all my AniRoll data</strong> in Settings → Account removes everything AniRoll keeps for your account, on the server and in this browser, in one step. Your AniList list stays as it is.',
            'The profile menu is shorter and clearer: you on top, your other accounts below, then just what you need.',
        ],
    },
    {
        id: '2026-10-19.4',
        title: 'One post per binge',
        items: [
            { rev: 4, text: 'When a new version of AniRoll comes out while you have it open, a note offers a <strong>reload</strong>. After an update only what changed is downloaded again.' },
            { rev: 3, text: 'Coming back to <strong>Home</strong> no longer stutters for a moment. The Discord helper\'s remover on Windows now works on the first run, even with the browser open.' },
            { rev: 2, text: 'Text posts join in too: an evening of episodes and the Watch Party post after it now show as one post.' },
            'In <strong>Social</strong>, when someone updates several shows in a row, you now see one post with a row per show: cover, title and what they watched, each with its own likes and replies.',
        ],
    },
    {
        id: '2026-10-18.3',
        title: 'Try your Anime DNA',
        items: [
            { rev: 3, text: '<strong>Follow</strong> people right from their profile in AniRoll, and delete your own posts and replies in Social, no trip to AniList needed.' },
            { rev: 2, text: 'The start page now shows <strong>Anime DNA</strong>: flip through three example viewers, or type your AniList name to see your own without logging in.' },
            'The <strong>ambient light</strong> in the player now follows the picture without lagging behind, also on wide 21:9 screens.',
        ],
    },
    {
        id: '2026-10-17',
        title: 'Any list for your party',
        items: [
            'Switching the anime of a <strong>Watch Party</strong> now offers every list: Watching, Planning, Paused, Completed and Dropped, one tab each.',
            'Your <strong>Discord status</strong> clears itself when AniRoll sits in a background tab for about two minutes with nothing playing, and comes back as soon as you return.',
        ],
    },
    {
        id: '2026-10-15',
        title: 'Back where you were',
        items: [
            'In the installed app there is now a <strong>back button</strong> next to the logo, and a swipe from the left edge goes back too.',
            'The phone\u2019s back button closes an open panel or dialog first instead of leaving the app.',
        ],
    },
    {
        id: '2026-10-14',
        title: 'Subtitles make room',
        items: [
            'Styled and Blu-ray subtitles now move up a little while the player controls show, like plain ones do.',
        ],
    },
    {
        // '.2': plain subtitles drawn by AniRoll, faster start, fixes; '.3': less data kept
        id: '2026-10-13.3',
        title: 'Your friends\u2019 calendars',
        items: [
            { rev: 3, text: 'Less about you on the server: error reports keep only the browser and system, Watch Party pictures come only from AniList, and backups are kept for 14 days.' },
            { rev: 2, text: 'Plain subtitles (SRT and the like) now look like proper ones: larger, white with a dark outline, no grey box, and out of the way of the controls.' },
            { rev: 2, text: 'AniRoll opens faster, and sign-in is safer: it only takes a login this browser asked for. The server no longer keeps logs with IP addresses.' },
            { rev: 2, text: 'Fixes: leaving the player while it asks where to continue, changes waiting offline getting lost, the calendar and search showing an older result after quick clicks, and the countdown on Home.' },
            'The <strong>Calendar</strong> can show what the people you follow are watching: pick <strong>Friends</strong>, and each episode shows who watches it. A tap on a face shows only theirs.',
            'Only for people who turned it on: share your own calendar in <strong>Settings → Lists</strong>. It is off until you do.',
        ],
    },
    {
        // '.2': Firefox draws styled subtitles without WebGL
        id: '2026-10-12.2',
        title: 'Pause the recap',
        items: [
            { rev: 2, text: 'Styled subtitles in <strong>Firefox</strong> and Zen should blink even less now.' },
            '<strong>Previously on</strong> can now be paused, switched to full screen and shown with subtitles (Space, F, C). Subtitles switched there stay for the episode after it.',
            'Notes in the player, like a saved episode, now appear at the top right instead of over the subtitles.',
            '<strong>AniRoll for Discord</strong>: Watch Party guests now show the show, the party’s episode and its cover, like the host. AniRoll also points out when the browser extension has an update.',
        ],
    },
    {
        id: '2026-10-11',
        title: 'Steadier subtitles in Firefox',
        items: [
            'Styled subtitles in <strong>Firefox</strong> and Zen should no longer blink away for a moment.',
            'What’s new shows every change of a busy day again: the tenth release of a day no longer counts as older than the ninth.',
        ],
    },
    {
        // '.2': episodes in the player, AniRoll for Discord
        // '.3': AniRoll for Discord in Firefox
        // '.4': the legacy design is gone, removing AniRoll for Discord
        // '.5': an older helper is pointed out
        // '.6': Previously on, ambient light, one player menu, the countdown follows the calendar
        // '.7': ambient light lights the black bars only
        // '.8': Anime DNA on the profile
        // '.9': taste match, closest tastes, the DNA over time, sharing it
        // '.10': Watch Party posts name every show and what was finished; steadier styled subtitles in Firefox
        id: '2026-10-10.10',
        title: 'Your Anime DNA',
        items: [
            { rev: 10, text: 'The <strong>Watch Party</strong> post now names every show of the evening, also after switching from the player, and says when a show was finished or completed.' },
            { rev: 9, text: 'How well do you <strong>match</strong>? Anyone\u2019s profile now shows it in percent: what you both love, where you part ways, and what they loved that you have not seen. Social shows it next to every friend, your profile your closest tastes.' },
            { rev: 9, text: '<strong>Share your DNA</strong>: a card with your picture and type, as a link that shows it in Discord & co. Whoever opens it sees how well you match. Your profile also keeps how your DNA changes, month by month.' },
            { rev: 8, text: '<strong>Anime DNA</strong> on your profile: what kind of viewer you are, quirks you never counted (the episode you usually drop a show at, the studio that never misses), and a picture only your list draws. It changes as you watch, and works on anyone\u2019s profile.' },
            { rev: 6, text: '<strong>Previously on</strong>: back to a show after two weeks or more, the last minute of the episode before plays first, right up to its ending. It never counts as watched.' },
            { rev: 7, text: '<strong>Ambient light</strong> in the player: where the picture leaves black bars (a 16:9 episode on a wide screen, a narrow window), they glow in its colours, scene by scene. A switches it, or the player menu.' },
            { rev: 6, text: 'One player menu with pages: audio and subtitles, quality and speed each open their own, so nothing needs scrolling.' },
            { rev: 6, text: 'Home’s countdown shows the next episode your calendar shows, and moves on an hour after it is out.' },
            { rev: 5, text: 'When AniRoll for Discord’s helper has an update, AniRoll tells you once and shows how to get it.' },
            { rev: 4, text: 'The <strong>legacy design</strong> is gone: AniRoll is Material 3 Expressive for everyone now. Settings → Discord also shows how to remove AniRoll for Discord again.' },
            { rev: 3, text: 'AniRoll for Discord now works in <strong>Firefox</strong>, Zen and LibreWolf too.' },
            { rev: 2, text: 'Your <strong>Discord status</strong> can now show what you watch in AniRoll: the episode with the time left, the show you look at, your Watch Party with a button to join. Set it up under Settings → Discord.' },
            { rev: 2, text: 'Pick any episode right in the <strong>player</strong>: the new Episodes button (or E) lists every episode in your Jellyfin, the one playing marked, with the seasons before and after one click away.' },
            'With live tracking off, the AniRoll server no longer keeps the list of shows in your <strong>Jellyfin</strong> library; turning live tracking off now deletes it, along with episodes still waiting to be saved.',
        ],
    },
    {
        // '.2': the Watch Party in the player
        // '.3': Jellyfin shows found by their TVDB/TMDB id
        id: '2026-10-09.3',
        title: 'Up next waits for the story',
        items: [
            { rev: 3, text: 'AniRoll now finds shows in your <strong>Jellyfin</strong> that Jellyfin names differently from AniList, and later parts that share a season, the moment your server is back online. Watching them in Jellyfin itself counts the right entry too.' },
            { rev: 2, text: 'Your <strong>Watch Party</strong> in the player: starting one says so right there, and the party button then shows who is in and how far, marked when someone\'s sync fell behind. End the party from there too, with or without a post.' },
            'In the player, <strong>Up next</strong> now knows where an episode really ends: a scene after the credits plays before it shows up, and credits with story in them can no longer be skipped by accident.',
            'Installed on an iPhone, AniRoll no longer hides its top bar under the status bar.',
            'Search results can now show the AniRoll logo.',
        ],
    },
    {
        // '.2': the move to aniroll.app
        // '.3': calmer Home, show pages, lists and Roll
        id: '2026-10-08.3',
        title: 'AniRoll moved to aniroll.app, and a calmer look',
        items: [
            { rev: 3, text: 'When none of your shows has a new episode yet, the big card on Home says when the next one airs and offers a <strong>Roll</strong> instead of a big number. With nothing left to watch, the small card next to it says you are caught up.' },
            { rev: 3, text: 'Show cards say one thing at a glance: how many episodes are waiting, or when the next one airs. Rows that go on to the side fade out at the edge.' },
            { rev: 3, text: 'Show pages are quieter: the facts read as two short phrases, tags and recommendations drop their extra percentages, and where to watch it sits with the other links at the end.' },
            { rev: 3, text: 'Pages show their outline while they load instead of a spinner.' },
            { rev: 2, text: 'AniRoll now lives at <strong>aniroll.app</strong>. Old links still work and bring you here, and you stay logged in with your Jellyfin and settings.' },
            'The roll on the front page stops exactly on one cover, without an edge of the next one showing, and every cover is there while it spins.',
            'AniRoll can now be found through Google and other search engines.',
        ],
    },
    {
        // '.2': Home's hero picks a show you can watch, show page actions and facts tidied; '.3': new shows found sooner
        id: '2026-10-06.3',
        title: 'A tidier show page and a new front page',
        items: [
            { rev: 2, text: 'The big card on Home is about a show with an episode <strong>ready to watch</strong>, instead of one that is still waiting for its next episode.' },
            { rev: 2, text: 'Show pages are calmer: the facts under the score are one line of text, the eight most fitting tags come first, and <strong>Remove from list</strong> moved into the status menu.' },
            { rev: 3, text: 'A show that just arrived on your Jellyfin gets its <strong>Play</strong> button after a minute, not ten.' },
            { rev: 2, text: 'Profiles without a banner of their own use the avatar instead of an empty grey block.' },
            'Show pages are much shorter: the <strong>score</strong> sits right under the title, and Characters, Reviews, Stats and the Trailer each have their own <strong>tab</strong>.',
            'When the countdown on Home is already about the show you are on, the clock next to it shows the episode after that.',
            'The tools on <strong>My List</strong> no longer get cut off when they wrap onto a second row, and the post you write after a Watch Party has room for its text.',
            'The front page lets you <strong>roll a show</strong> right away and shows what a Watch Party invite looks like.',
        ],
    },
    {
        // '.2': running Planning shows in the week, the changelog as a page; '.3': profiles cached
        id: '2026-10-05.3',
        title: 'Premieres in your week',
        items: [
            '<strong>Your week</strong> on Home now shows the premieres from your Planning list too, not just the shows you are watching.',
            { rev: 2, text: 'Planned shows that already started count in <strong>Your week</strong> as well, on the day they air.' },
            { rev: 2, text: '<strong>What’s new</strong> in the profile menu opens a page of its own now, with a button back to where you were. New features still greet you in a pop-up.' },
            { rev: 3, text: 'Other people’s profiles open faster: AniRoll keeps them for a while instead of asking AniList every time.' },
        ],
    },
    {
        id: '2026-10-04.6',
        title: 'A smarter player, your list at a glance, and a faster start',
        items: [
            { rev: 6, text: 'The countdown on Home shows the show’s cover, a ring that fills up until it starts, and when it airs. The last hour counts down to the second.' },
            { rev: 6, text: 'AniRoll has a version number now: you find it next to the title of What’s new.' },
            { rev: 5, text: '<strong>Start a Watch Party right from the player</strong>: one button, and the invite link is in your clipboard. Starting a party anywhere else copies the link too.' },
            { rev: 5, text: 'The player shows the file’s <strong>chapters</strong> on the wave, with their names when you point at them.' },
            { rev: 5, text: 'Skip intro and Skip credits step aside after a few seconds, and Watch credits really means it.' },
            { rev: 4, text: '<strong>Play the next episode right from Home</strong>: the Up next card has a Play button when your Jellyfin has the episode.' },
            { rev: 4, text: 'Watch Party invites show the show you are on right now in Discord and other chats: copy the link again after switching shows.' },
            { rev: 3, text: 'Watch Parties are live: the host’s next episode, who joined, votes and “Roll together” reach everyone within a second instead of up to half a minute.' },
            { rev: 3, text: '<strong>Play the next episode right from the Watch Party</strong>, from your own Jellyfin, with every other episode one tap away. The host’s counter follows what you play.' },
            'The player answers every key: volume, speed (<strong>[</strong> and <strong>]</strong>), subtitle timing (<strong>Z</strong> and <strong>X</strong>), <strong>0–9</strong> to jump, <strong>Shift+N</strong> for the episode before. Speed, subtitle timing and size are in the menus too.',
            { rev: 2, text: '<strong>Skip intros automatically</strong>, with Undo: for every show under Settings → Jellyfin → Player, or for one show in the player. Intro and credits show on the wave, and the label above it says when you are in one.' },
            'Up next shows the episode’s picture and length. After a few episodes in a row it asks whether you are still watching, and <strong>Stop after this episode</strong> waits for you.',
            'Finished a show? Rate it right there: on the player’s last card, or when +1 completes it on Home or My List.',
            'Media keys, headset buttons and the lock screen control the player; the tab shows the episode.',
            'Jellyfin marks only the right season as played now, and only when your progress changed. Files with two episodes count as both. A series AniRoll cannot match can be <strong>linked by hand</strong>, even when its second part starts at episode 13.',
            'Invite friends to your Jellyfin with a link: it opens AniRoll with your server filled in.',
            'My List: an <strong>All</strong> tab, <strong>Behind</strong> and genre filters, more ways to sort, your score in one tap, an <strong>export</strong> for MyAnimeList, and changes from anywhere show at once.',
            'Home tells you what aired since your last visit and how long catching up takes; shows you have not touched in weeks can go to Paused in one tap.',
            '<strong>Not interested</strong> on a recommendation keeps it away, on every device.',
            'Search finds your own shows from the first letter. Related titles say where they stand on your list and add a sequel with one tap.',
            'Social hides posts and replies about episodes you have not seen yet, and a binge shows as one post. Notifications include mentions and messages, and open the thread right there.',
            'Watch Party: rate each episode together, edit the post before it goes out, see who else is watching, and invite links show the show in chat apps.',
            'Roll: the match for your own Planning shows, <strong>Fits you best</strong>, and a time filter: tonight, a weekend, or a long haul.',
            'Calendar: <strong>Add to my calendar</strong> puts the week into your phone’s calendar.',
            'AniRoll starts faster, and saving an episode no longer reloads your whole list.',
            'Easier to use with a keyboard and a screen reader, and on phones the details slide up as a proper sheet.',
        ],
    },
    {
        // '.2': played and the resume spot reach Jellyfin with an API key too
        // '.3': confirmed changes follow the account
        // '.4': stream recovery, the end card, offline saves
        id: '2026-10-02.4',
        title: 'Next episode, and intros to enjoy',
        items: [
            'A <strong>Next episode</strong> button sits next to the time in the player; N does the same.',
            '<strong>Skip intro</strong> and <strong>Skip credits</strong> step back after a few seconds, so the opening can play on its own. Move the mouse and they are there again.',
            'Connected to Jellyfin with an API key? Episodes you finish in AniRoll now count as <strong>played in Jellyfin</strong> too, and it remembers where you stopped.',
            'What you confirmed here stays confirmed on every device you sign in on: this list pops up once per change, not once per browser.',
            'The player <strong>reconnects by itself</strong> when the stream drops, right where it stopped; Try again continues there too.',
            'After the last episode you have, a card says what is next: when the next one airs, whether it is missing from your library, or the <strong>next season</strong> to add to Planning.',
            'Offline for a moment? Changes to your list are kept and go out as soon as you are back.',
        ],
    },
    {
        // '.2': subtitles kept per show, the feed fresh after a party
        // '.3': rewatches counted in Social
        // '.4': the Home countdown falls back to the next premiere
        id: '2026-10-01.4',
        title: 'Browse by tag',
        items: [
            'The <strong>tags</strong> on a show’s page open Browse with every show that carries them; tap the tag chip there to switch it off again.',
            'The wave on the player’s progress bar moves a little calmer.',
            'The <strong>subtitles</strong> you pick stay for the next episode of the show, switched off included.',
            'After a Watch Party, its post and your friends’ episodes show in Social right away instead of minutes later.',
            'Rewatches in Social say which time it is: <strong>rewatched a 2nd time</strong>, only in AniRoll.',
            'Nothing you watch airing right now? The <strong>countdown</strong> on Home counts down to the next show from your Planning list instead.',
        ],
    },
    {
        // '.2': Up next with a countdown
        // '.3': the episode list, Watch credits
        // '.4': choosing the audio track
        // '.5': Material 3 Expressive for everyone, quality and stats in the player
        // '.6': Continue or start over
        id: '2026-09-30.6',
        title: 'Material 3 for everyone, and your Jellyfin right in AniRoll',
        items: [
            '<strong>Material 3 Expressive</strong> is AniRoll’s design now, in the colours of the show you watched last. The first design stays under Settings as <strong>Legacy design</strong>.',
            'The colour style (Tonal, Vibrant, Expressive) now also shapes the colours taken from your show.',
            'Shows in your Jellyfin library get a <strong>Play</strong> button: episodes play in AniRoll, and finishing one ticks it off on AniList.',
            'It picks up where you stopped, and Jellyfin only converts what your browser can’t play.',
            '<strong>Subtitles</strong> look the way the release made them: styled signs and karaoke with the file’s own fonts, and Blu-ray subtitles too.',
            '<strong>Skip intro</strong>, recaps and credits with one press, when your server knows where they are.',
            'When the credits roll, <strong>Up next</strong> counts down to the next episode; its subtitles are already waiting. Rather see the credits? <strong>Watch credits</strong>, and it asks again at the very end.',
            'Dual audio? Pick the <strong>audio track</strong> next to the subtitles; AniRoll keeps it for the rest of the show.',
            'An episode you stopped part-way asks: <strong>Continue</strong> where you left off, or <strong>Start over</strong>. Your place follows you to any device through Jellyfin.',
            'The gear sets the <strong>quality</strong>: Auto measures your connection, Maximum plays the original, or pick a bitrate. <strong>Stats for nerds</strong> (I) shows what plays and how.',
            '<strong>Episodes</strong> next to Play lists every episode your Jellyfin has, with the seasons before and after: start any of them, for a rewatch or one you skipped.',
            'Signing in to Jellyfin works with <strong>Quick Connect</strong>: confirm a code in Jellyfin, no password typed into AniRoll.',
        ],
    },
    {
        // '.2': voice actor pages, spoiler tags on request, the new progress wave
        // '.3': the Watch Party page in Material 3
        id: '2026-09-28.3',
        title: 'Starting soon, studios, voice actors and a fairer Roll',
        items: [
            'Home shows what’s <strong>starting soon</strong> from your Planning list, with how long until its first episode.',
            'My List can be <strong>filtered by format</strong>: TV, movies, OVAs, ONAs or specials, one tap on a chip.',
            'A show’s <strong>studios</strong> are cards now, and each opens a <strong>studio page</strong> with everything they made.',
            'Related shows appear as <strong>covers</strong> you can scroll through, not as a list of names.',
            '<strong>Roll</strong> no longer picks the same show again soon: every show gets its turn before one comes back.',
            'Every character shows their <strong>voice actor</strong>; tap one to see all the anime they voice, and who they play there.',
            'Tags that give away the story stay hidden until you tap <strong>Show spoiler tags</strong>.',
            'Material 3: progress runs as a wave up to a round dot, like Android’s media player; after it the line goes on flat.',
            'Material 3: the <strong>Watch Party</strong> page got a new look — the show’s banner behind it, a big episode counter, the people and the invite on the side.',
        ],
    },
    {
        // '.2': joining a Watch Party broke after this entry went live; the fix brings it back to everyone.
        // '.3': scores out of 100 everywhere
        id: '2026-09-27.3',
        title: 'A new Home, and Material 3 follows your pointer',
        video: { src: 'media/design-aniroll.mp4', poster: 'media/design-aniroll.jpg', label: 'The new Home in action' },
        items: [
            '<strong>Home</strong> opens on the show you’re on: its banner, your progress and <strong>Watched episode N</strong> right there.',
            'Below it: a <strong>live countdown</strong> to your next episode, what’s ready to watch, what airs this week.',
            'Continue Watching starts with your second show, so nothing appears twice.',
            'In Material 3 the <strong>pointer takes the shape</strong> of what it points at: a cookie on buttons, a flower on shows.',
            'Material 3: every cover on Home opens its show, and the detail panel pushes the page aside.',
            'Material 3: the progress wave ends in a dot, on top or at the bottom, wherever the wave stops.',
            '<strong>Fixed:</strong> joining a Watch Party failed with an error for a few hours. It works again.',
            'Scores are always <strong>out of 100</strong> in AniRoll. Scores kept as 10 points, 5 stars or smileys on AniList are converted.',
            '<strong>Fixed:</strong> with a 10 point, 5 star or smiley format on AniList, My List showed some scores wrong.',
        ],
    },
    {
        id: '2026-09-26',
        title: 'Material 3 Expressive, your own colours, scores your way',
        // A clip behind "See it in action": the dialog widens and plays it in place
        video: { src: 'media/m3.mp4', poster: 'media/m3.jpg', label: 'Material 3 Expressive in action' },
        items: [
            'A second design: <strong>Material 3 Expressive</strong>. Switch it on in Settings → Appearance.',
            'It wears the colours of the <strong>show you watched last</strong>: its cover becomes a soft wallpaper and every surface follows. Or choose a palette of your own.',
            'Home opens on your next episode, with widgets for the next airing, what’s ready to watch and your week.',
            'Everything answers your touch: ripples, springy motion and a little burst for every episode you mark.',
            'Pick <strong>any colour by hex code</strong> in both designs: type it in or use the colour picker.',
            'Scores follow your <strong>AniList score format</strong>: 100 points, 10 with or without decimals, 5 stars or 3 smileys.',
            'Jellyfin no longer undoes an episode count you corrected by hand.',
        ],
    },
    {
        // '.2': the day's entry grew after it went live — a new id brings it back for whoever confirmed it
        id: '2026-09-25.2',
        title: 'Roll recommendations, tidier settings, a livelier front page',
        items: [
            'Roll can include <strong>recommended titles</strong> that are not on your list yet: tick “Include recommended titles”.',
            'A recommended pick shows its match and why it was suggested, with <strong>Plan to Watch</strong> right there.',
            'The front page shows AniRoll in action: short clips of Roll, My List, the calendar and the taste match.',
            'The top bar turns frosted once you scroll, so the page glides softly underneath.',
            '<strong>Settings</strong> are sorted into tabs: Appearance, Lists, Watch Party and Jellyfin.',
        ],
    },
    {
        id: '2026-09-22.2',
        title: 'A roomier calendar week',
        notifyUntil: new Date(2026, 10, 1),
        notice: {
            heading: 'The calendar week got roomier',
            items: [
                'On big screens the week uses the <strong>full width</strong>, and every day fills its column.',
                'Each episode shows its <strong>time</strong> first, a bigger cover and up to three lines of title.',
                'Shows on your list say where you stand: <strong>Next up</strong>, <strong>2 behind</strong>, <strong>Watched</strong> or <strong>Planning</strong>.',
            ],
        },
        items: [
            'The week view uses the full width of big screens; days fill their column.',
            'Time first, bigger covers, titles up to three lines.',
            'Your shows show where you stand: <strong>Next up</strong>, <strong>N behind</strong>, <strong>Watched</strong> or <strong>Planning</strong>.',
        ],
    },
    {
        id: '2026-09-22',
        title: 'Navigation and calendar',
        tabs: true,
        notifyUntil: new Date(2026, 10, 1),
        notice: {
            heading: 'A few things moved',
            items: [
                'Browse, Season and Calendar are now under <strong>Discover</strong>.',
                '<strong>My List</strong> sits right next to Home.',
                'The calendar opens on <strong>this week</strong>; Month is one click away.',
            ],
        },
        items: [
            'Five tabs: Home, My List, Roll, Discover, Social. Browse, Season and Calendar now live under <strong>Discover</strong>.',
            'The calendar opens on <strong>this week</strong>, with airing times. Month is one click away.',
            'My List → Planning: <strong>Roll from this list</strong>.',
            'Posts show headings, lists and quotes. <strong>Reply</strong> in a thread mentions that person.',
            'Every card and list entry opens with the keyboard; dialogs close with Escape.',
            'Respects “Reduce motion” in your system settings.',
            'Fonts come from AniRoll itself — nothing is loaded from Google any more.',
        ],
    },
];
const due = (x) => !x.from || Date.parse(x.from) <= Date.now();
const SHOWN = CHANGES.filter(due).map(c => {
    const items = c.items.filter(item => typeof item === 'string' || due(item));
    const rev = Math.max(1, ...items.map(item => (typeof item === 'string' ? 1 : item.rev || 1)));
    return items.length === c.items.length ? c : { ...c, items, id: rev > 1 ? `${c.id.slice(0, 10)}.${rev}` : c.id.slice(0, 10) };
});
const LATEST = SHOWN[0].id;
const dateOf = (c) => new Date(`${c.id.slice(0, 10)}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

const OLD_TABS = [['home', 'Home'], ['roll', 'Roll'], ['search', 'Browse'], ['season', 'Season'], ['calendar', 'Calendar'], ['social', 'Social'], ['list', 'My List']];
const NEW_TABS = [['home', 'Home'], ['list', 'My List'], ['roll', 'Roll'], ['discover', 'Discover'], ['social', 'Social']];
const MERGED = ['search', 'season', 'calendar'];

// Ids in release order: as text, '2026-10-10.10' would come before '2026-10-10.9'
const orderOf = (id) => (id ? `${String(id).slice(0, 10)}.${String(revOf(id)).padStart(4, '0')}` : '');
const isNewer = (a, b) => orderOf(a) > orderOf(b);

function seen() {
    try { return localStorage.getItem(SEEN_KEY) || ''; } catch { return LATEST; }
}
// confirmed: someone closed the dialog, so the account learns it too (every device stays quiet)
function markSeen(confirmed = true) {
    try {
        localStorage.setItem(SEEN_KEY, LATEST);
        if (confirmed) localStorage.removeItem(AUTO_KEY);
        else localStorage.setItem(AUTO_KEY, '1');
    } catch { /* storage blocked */ }
    if (confirmed) saveAccountState('changes', LATEST);
    document.documentElement.classList.remove('whatsnew-unread');
}

// What the account confirmed on another device. A browser that marked itself up to date takes the
// account's answer; otherwise the newer of the two wins and the account hears of a newer one.
// True when the account has an answer: a new browser then counts as a returning visitor.
async function syncSeen() {
    const remote = (await accountState()).changes;
    let auto = false;
    try { auto = localStorage.getItem(AUTO_KEY) === '1'; } catch { /* no storage */ }
    const local = seen();
    if (typeof remote === 'string' && remote && (auto || isNewer(remote, local))) {
        try { localStorage.setItem(SEEN_KEY, remote); localStorage.removeItem(AUTO_KEY); } catch { /* no storage */ }
    } else if (!auto && local && isNewer(local, remote || '')) {
        saveAccountState('changes', local);
    }
    document.documentElement.classList.toggle('whatsnew-unread', hasUnread());
    return typeof remote === 'string' && !!remote;
}
export const hasUnread = () => isNewer(LATEST, seen());

// Call first thing on start, before anything else writes to storage: a browser that has AniRoll
// data already knew the old layout. A new one never sees the "things moved" notice — it is
// marked as up to date right away, or it would count as returning on its second visit.
export function noteVisitor() {
    let returning = false;
    try {
        for (let i = 0; i < localStorage.length; i++) {
            if (localStorage.key(i)?.startsWith('aniroll_')) { returning = true; break; }
        }
    } catch { return false; }
    if (!returning) markSeen(false);
    return returning;
}

// Everything a returning visitor has not confirmed yet — on every visit until "Got it", oldest first.
// An entry with a `notice` uses that wording (and the tab animation) until `notifyUntil`, after that
// its changelog text.
const noticeOn = (c) => !!c.notice && new Date() < c.notifyUntil;
const headingOf = (c) => noticeOn(c) ? c.notice.heading : c.title;
const itemText = (item) => typeof item === 'string' ? item : item.text;
// The release of its day an id stands for: '2026-10-04' is 1, '2026-10-04.3' is 3
const revOf = (id) => Number(String(id).split('.')[1]) || 1;
// Of an entry confirmed earlier the same day, only the items added since
function itemsOf(c) {
    if (noticeOn(c)) return c.notice.items;
    const confirmed = seen();
    // Entries from before items carried their release show whole, as they always did
    const sameDay = confirmed.slice(0, 10) === c.id.slice(0, 10) && c.items.some(item => item.rev);
    return c.items.filter(item => !sameDay || (item.rev || 1) > revOf(confirmed)).map(itemText);
}
function pendingNotices() {
    return SHOWN.filter(c => isNewer(c.id, seen()) && itemsOf(c).length).reverse();
}

// The one-time notice: returning visitors, everything they have not confirmed with "Got it"
export function maybeShowMoveNotice(returning) {
    setTimeout(async () => {
        // Confirmed on another device: nothing to show here; known to the account: not new here either
        if (await syncSeen()) returning = true;
        if (!returning || !pendingNotices().length) return;
        // Not on top of something else (a dialog, the OAuth redirect, a page that failed)
        if (document.querySelector('[aria-modal="true"]')) return;
        showNotice();
    }, 1200);
}

// The changelog is a page of its own (#/whatsnew), with a way back to the page it was opened from
let cameFrom = null;
export function openChangelog() {
    const hash = location.hash || '#/';
    if (hash.startsWith('#/whatsnew')) return;
    const name = document.title.replace(/ · AniRoll$/, '');
    cameFrom = { hash, label: hash === '#/' ? 'Home' : name !== 'AniRoll' ? name : '' };
    location.hash = '/whatsnew';
}

export function renderChangelog({ content }) {
    const back = cameFrom || { hash: '#/', label: 'Home' };
    content.innerHTML = `<div class="page-enter whatsnew-page">
        <a class="glass-btn glass-btn-secondary whatsnew-back" href="${esc(back.hash)}"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20z"/></svg>${back.label ? `Back to ${esc(back.label)}` : 'Back'}</a>
        <h1 class="section-title">What's new <span class="whatsnew-release">AniRoll ${RELEASE}</span></h1>
        <div class="box whatsnew">
            ${SHOWN.map((c, i) => `<section class="whatsnew-entry">
                <header class="whatsnew-side"><div class="whatsnew-date">${dateOf(c)}</div><h2 class="whatsnew-title">${esc(c.title)}</h2></header>
                <div class="whatsnew-body">
                    ${c.tabs && SHOWN.findIndex(x => x.tabs) === i ? tabBar() : ''}
                    ${c.video ? videoTeaser(c.video) : ''}
                    <ul class="whatsnew-list">${c.items.map(item => `<li>${itemText(item)}</li>`).join('')}</ul>
                </div>
            </section>`).join('')}
        </div>
    </div>`;
    markSeen();
    wireMedia(content.querySelector('.whatsnew'));
    return () => content.querySelectorAll('.whatsnew-demo').forEach(d => clearTimeout(d._timer));
}

function tabBar() {
    return `<div class="whatsnew-demo" aria-hidden="true">
        <div class="whatsnew-bar"></div>
        <div class="whatsnew-demo-foot">
            <span class="whatsnew-stage">Before</span>
            <button type="button" class="whatsnew-replay" tabindex="-1">Replay</button>
        </div>
    </div>`;
}

function videoTeaser(v) {
    return `<button type="button" class="whatsnew-watch" data-src="${esc(v.src)}" data-poster="${esc(v.poster)}" aria-label="${esc(v.label)}">
        <img src="${esc(v.poster)}" alt="" loading="lazy">
        <span class="whatsnew-watch-label"><span class="whatsnew-watch-play" aria-hidden="true"><svg data-icon="play_arrow" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l10.5-6.5z"/></svg></span>See it in action</span>
    </button>`;
}

function showNotice() {
    const overlay = document.createElement('div');
    overlay.className = 'modal-backdrop whatsnew-backdrop';
    const where = document.getElementById('login-btn')?.hidden === false
        ? 'at the bottom of the home page'
        : 'in the profile menu';
    const pending = pendingNotices();
    const single = pending.length === 1;
    overlay.innerHTML = `<div class="modal-content whatsnew">
            <div class="whatsnew-kicker">${single ? 'New in AniRoll' : 'Since your last visit'}</div>
            <h2 class="modal-title">${single ? headingOf(pending[0]) : 'A few things changed'}</h2>
            ${pending.map(c => `<section class="whatsnew-entry">
                ${single ? '' : `<h3 class="whatsnew-heading">${headingOf(c)}</h3>`}
                ${c.tabs && noticeOn(c) ? tabBar() : ''}
                ${c.video ? videoTeaser(c.video) : ''}
                <ul class="whatsnew-list">${itemsOf(c).map(item => `<li>${item}</li>`).join('')}</ul>
            </section>`).join('')}
            <p class="whatsnew-note">Everything that changed: <em>What's new</em> ${esc(where)}.</p>
            <div class="whatsnew-actions"><button type="button" class="glass-btn glass-btn-primary" data-close>Got it</button></div>
        </div>`;
    document.body.appendChild(overlay);

    const box = overlay.querySelector('.whatsnew');
    const close = () => {
        release();
        overlay.remove();
        markSeen();
        // The notice points at the real tabs; the changelog page doesn't need to any more
        if (overlay.querySelector('.whatsnew-demo')) pointAtTabs();
    };
    const release = openDialog(box, { label: box.querySelector('.modal-title').textContent, onClose: close, focus: '[data-close]' });
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    overlay.querySelector('[data-close]').addEventListener('click', close);

    wireMedia(box);
}

function wireMedia(box) {
    // "See it in action": the box grows wide and the clip plays where the teaser was
    box.querySelectorAll('.whatsnew-watch').forEach(btn => btn.addEventListener('click', () => {
        const video = document.createElement('video');
        Object.assign(video, { src: btn.dataset.src, poster: btn.dataset.poster, muted: true, loop: true, playsInline: true });
        video.className = 'whatsnew-video';
        video.setAttribute('aria-label', btn.getAttribute('aria-label'));
        if (prefersReducedMotion()) video.controls = true;
        else video.autoplay = true;
        box.classList.add('is-wide');
        btn.replaceWith(video);
        video.play?.().catch(() => { video.controls = true; });
    }));

    const demo = box.querySelector('.whatsnew-demo');
    if (demo) {
        demo.querySelector('.whatsnew-replay').addEventListener('click', () => playTabs(demo));
        playTabs(demo);
    }
}

/** @param {string[]} tab [key, label] */
const chip = ([key, label], extra = '') => `<span class="whatsnew-tab${extra}" data-k="${key}">${label}</span>`;

// Old bar → new bar. FLIP: measure where every tab was, lay out the new order, then let each
// tab glide from its old spot. The three Discover tabs fly into Discover and fade out.
function playTabs(demo) {
    const bar = demo.querySelector('.whatsnew-bar');
    const stage = demo.querySelector('.whatsnew-stage');
    const replay = demo.querySelector('.whatsnew-replay');
    clearTimeout(demo._timer);
    bar.getAnimations({ subtree: true }).forEach(a => a.cancel());

    const showNew = () => {
        bar.innerHTML = NEW_TABS.map(t => chip(t, t[0] === 'discover' ? ' is-new' : t[0] === 'list' ? ' is-moved' : '')).join('');
        stage.textContent = 'Now';
    };
    if (prefersReducedMotion()) {
        showNew();
        replay.hidden = true;
        return;
    }

    bar.innerHTML = OLD_TABS.map(t => chip(t, MERGED.includes(t[0]) ? ' is-leaving' : '')).join('');
    stage.textContent = 'Before';
    replay.hidden = true;
    // The old bar can wrap where the new one does not: keep the height, or the dialog jumps
    bar.style.minHeight = '';
    bar.style.minHeight = `${bar.offsetHeight}px`;

    demo._timer = setTimeout(() => {
        const origin = bar.getBoundingClientRect();
        const before = {};
        bar.querySelectorAll('[data-k]').forEach(el => {
            const r = el.getBoundingClientRect();
            before[el.dataset.k] = { x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height };
        });

        showNew();
        const after = {};
        bar.querySelectorAll('[data-k]').forEach(el => {
            const r = el.getBoundingClientRect();
            after[el.dataset.k] = { x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height };
        });
        const ease = 'cubic-bezier(0.22, 1, 0.36, 1)';

        // Tabs that stay glide to their new place
        bar.querySelectorAll('[data-k]').forEach(el => {
            const from = before[el.dataset.k];
            const to = after[el.dataset.k];
            if (!from) return;
            el.animate([{ transform: `translate(${from.x - to.x}px, ${from.y - to.y}px)` }, { transform: 'none' }],
                { duration: 750, easing: ease });
        });

        // Browse, Season, Calendar: ghosts at their old spots, pulled into Discover
        const target = after.discover;
        MERGED.forEach((key, i) => {
            const from = before[key];
            const ghost = document.createElement('span');
            ghost.className = 'whatsnew-tab is-leaving whatsnew-ghost';
            ghost.textContent = OLD_TABS.find(t => t[0] === key)[1];
            ghost.style.left = `${from.x}px`;
            ghost.style.top = `${from.y}px`;
            bar.appendChild(ghost);
            const dx = target.x + target.w / 2 - (from.x + from.w / 2);
            const dy = target.y + target.h / 2 - (from.y + from.h / 2);
            ghost.animate([
                { transform: 'none', opacity: 1 },
                { transform: `translate(${dx}px, ${dy}px) scale(0.55)`, opacity: 0 },
            ], { duration: 650, delay: i * 70, easing: ease, fill: 'forwards' }).onfinish = () => ghost.remove();
        });

        bar.querySelector('[data-k="discover"]')?.animate([
            { opacity: 0, transform: 'scale(0.7)' },
            { opacity: 1, transform: 'scale(1.08)', offset: 0.7 },
            { opacity: 1, transform: 'scale(1)' },
        ], { duration: 600, delay: 380, easing: ease, fill: 'backwards' });

        setTimeout(() => { replay.hidden = false; }, 1100);
    }, 1100);
}

// After closing: the real My List and Discover tabs light up for a moment
function pointAtTabs() {
    const tabs = document.querySelectorAll('.nav-links [data-page="discover"], .nav-links [data-page="list"], .mobile-tabbar [data-page="discover"], .mobile-tabbar [data-page="list"]');
    tabs.forEach(el => el.classList.add('whatsnew-hint'));
    setTimeout(() => tabs.forEach(el => el.classList.remove('whatsnew-hint')), 2600);
}
