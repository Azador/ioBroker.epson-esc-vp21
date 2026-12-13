# Older changes
## 0.3.0 (2026-11-08)
* (Azador) Requires Node.js >= 22 (Node.js 20 is end of life) and js-controller >= 7.2.2
* (Azador) Updated dependencies
* (Azador) Added tier and licenseInformation to io-package.json

## 0.2.0 (2026-11-07)
* (Azador) Automatic reconnect (with backoff) when the connection to the projector is lost
* (Azador) Robust parsing of replies split or merged by TCP, timeout for unanswered commands
* (Azador) No more duplicate commands in the queue, user commands are sent before pending polls
* (Azador) Fixed poll interval setting in the admin UI (was stored under a wrong key)
* (Azador) Fixed command name for tracking (TRACKING)
* (Azador) Fixed state changes for instance numbers >= 10
* (Azador) Removed unused lib/tools.js and the invalid npm script "publish"
* (Azador) Requires Node.js >= 20, js-controller >= 6.0.11 and admin >= 7.6.17
* (Azador) Added unit tests for the protocol handling, fixed test and lint setup
* (Azador) Existing objects are updated on start; added min/max/unit, corrected roles
* (Azador) Invalid or out-of-range values are no longer sent to the projector
* (Azador) Removed old materialize admin files
* (Azador) Documented configuration and states in the README

## 0.1.6 (2022-11-04)
* (Azador) Cleanup of change log.
* (Azador) Cleanup of README.
* (Azador) Added further support for Epson EH-LS12000.
* (Azador) Some bug fixes.

## 0.1.5 (2022-10-30)
* (Azador) Added release script plugins for iobroker and license
* (Azador) Removed problem with test:integration
* (Azador) Added new projector Epson EH-LS12000 and objects zoom and focus for this projector

## 0.1.1 (2022-06-09)
* (Azador) npm integration
* (Azador) Changed to Admin 5 configuration

## 0.1.0 (2022-04-12)
* (Azador) Initial Release
