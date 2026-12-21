# Getting Updraft for iPhone onto the App Store

This Mac (a 2017 MacBook Pro on macOS Ventura) can only run Xcode 15.2. Since April 28, 2026,
App Store Connect only accepts apps built with Xcode 26 or later. So builds happen in
**Xcode Cloud**, Apple's build service. It uses the latest Xcode on Apple's servers, and it's
included with an Apple Developer Program membership (25 compute hours a month).

The project still opens, builds and runs in the iOS 17.2 simulator with Xcode 15.2 here.

## 1. Membership (you)

- Enroll at developer.apple.com/programs ($99/year). Wait until Apple confirms it.
- In App Store Connect, accept the latest agreements (Business → Agreements).

## 2. Signing (you, in Xcode)

1. Open `ios/Updraft.xcodeproj`.
2. Select the **Updraft** target → **Signing & Capabilities**.
3. Pick your team under **Team** and keep **Automatically manage signing** on.
4. The bundle ID is `app.updraft.remote`. If Apple says it's taken, change it to something
   unique, for example `com.<yourname>.updraft`.

## 3. Create the app record (you, App Store Connect)

1. App Store Connect → **Apps** → **+** → **New App**.
2. Platform: iOS. Name: "Updraft" (if it's taken, try "Updraft Remote" or "Updraft for Mac").
3. Primary language: English (U.S.).
4. Bundle ID: the one from step 2. SKU: `updraft-ios-1`.

## 4. Connect Xcode Cloud (you, in Xcode)

1. In Xcode, open the Report navigator (⌘9) → **Cloud** → **Get Started**.
2. Choose the **Updraft** product and the **Updraft** scheme.
3. Grant Xcode Cloud access to the GitHub repository when it asks.
4. Edit the default workflow:
   - **Environment:** Xcode version "Latest Release".
   - **Start condition:** changes to `main`.
   - **Actions:** Archive, platform iOS, deployment preparation "TestFlight and App Store".
   - **Post-actions:** TestFlight Internal Testing, with your Apple ID as a tester.
5. Start a build. When it finishes, install **TestFlight** on your iPhone and you'll see Updraft.

Every push to `main` builds a new TestFlight version. Raise `CURRENT_PROJECT_VERSION` in the
project, or let Xcode Cloud number the builds (Workflow → Environment → build number).

## 5. Test on your iPhone (you)

1. On your Mac, open Updraft → **Settings → Phone → Pair a phone**.
2. On your iPhone (same Wi-Fi), open Updraft. Pick your Mac and type the 6-digit code.
3. Allow **Local Network** and **Bluetooth** when iOS asks. Allow the microphone and speech
   recognition the first time you tap the mic.
4. On the Mac, allow Updraft to use **Bluetooth**, and click **Allow** if macOS asks whether it
   may accept incoming network connections.
5. Away from your Wi-Fi, the phone connects over Bluetooth instead: keep it within about 10 m
   of the Mac. The first Bluetooth connection asks to pair the two devices. Video is smaller and
   slower over Bluetooth.

## 6. Listing (paste into App Store Connect)

**Subtitle** (30 characters max): Control your Mac by voice

**Promotional text:** Say or type what you want and watch your Mac do it, live, from your iPhone.

**Description:**

Updraft lets you control your Mac from your iPhone. Say or type a request like "open my
calendar and add lunch with Dana on Friday", and Updraft on your Mac does it while you watch the
screen live on your phone.

- Talk or type, and change your mind mid-task. Your newest instruction wins.
- Watch your Mac's screen live while it works.
- Approve the big stuff. Before anything is sent, deleted, bought or published, your phone
  asks you first.
- Stop anytime with one tap.
- Private by design. Your iPhone connects only to your own Mac, over your own Wi-Fi, after a
  one-time pairing code. Password fields are blacked out before any frame leaves your Mac.

Requires the free Updraft app for macOS, running on the same Wi-Fi network. Updraft on your Mac
uses the AI service you choose (such as Claude or ChatGPT, through their official apps) to
operate the computer.

**Keywords:** remote,mac,voice,assistant,automation,control,ai,agent,desktop,shortcut

**Category:** Productivity. **Age rating:** 4+ (no objectionable content).

**Privacy ("App Privacy" questionnaire):** Data not collected. The app has no analytics and no
accounts, and it talks only to your own Mac.

**Privacy policy URL:** required. Host `ios/PRIVACY.md` at a public web address (for example a
public GitHub Gist, or GitHub Pages) and paste that link.

**Screenshots:** 6.9-inch iPhone screenshots are required. In the demo (Pair screen → Try the
demo), take screenshots on an iPhone or in the Xcode Cloud-built TestFlight app. Show the live
screen, the transcript and an approval prompt.

## 7. Notes for App Review (paste into "App Review Information" → Notes)

> Updraft for iPhone is a remote control for the Updraft app on a Mac. It connects only to a
> Mac on the same local network, after a 6-digit pairing code shown on that Mac.
>
> To review it without a Mac: on the first screen tap Continue, then **Try the demo**. The demo
> plays a scripted session on a pretend Mac. Type any request (for example "check the weather in
> Lisbon") and tap send. You'll see the live screen update, Claude's progress, and an approval
> prompt (Allow / Don't allow). Nothing is sent anywhere in the demo.
>
> Permissions: Local Network and Bluetooth (to find and connect to the user's own Mac, over Wi-Fi
> or, when they aren't on the same network, Bluetooth), Microphone and Speech Recognition (only
> when the user taps the mic, to turn speech into text). The app collects no data.

Attach a short screen recording of the real thing: the iPhone controlling a Mac. Reviewers
often ask for one when an app needs other hardware.

## 8. Submit (you decide)

When a TestFlight build works on your phone: App Store Connect → your app → **iOS App 1.0** →
pick the build, fill the fields above, then **Add for Review** → **Submit**. Review usually
takes one to three days. Apple can still reject it. The most likely reason is that reviewers
need a Mac running Updraft, which the demo mode and the recording are there to cover.
