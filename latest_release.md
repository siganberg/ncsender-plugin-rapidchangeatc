## What's Changed

### ✨ New Features
- **One prompt for a manual swap**: changing between two tools that are both outside the magazine now shows a single "Swap the bit" prompt naming the tool to take out and the tool to put in, instead of a Manual Unload prompt followed by a Manual Load prompt.
- The probe is included when it is loaded by hand: probe → bit and bit → probe are one prompt too. A probe with its own Probe Load or Unload routine keeps its own flow.
- The tool number stays on the old tool until you press Continue, so an Abort at the prompt leaves the right tool shown.

The single prompt needs the ncSender release after Pro v2.0.372 / Community v2.0.262. On an older ncSender the prompts are the same as before.

### 🐛 Bug Fixes
- Loading or unloading the probe by hand paused the machine with no prompt on screen. The Load Probe and Unload Probe prompts are now shown.
- Cancelling a tool change from the spindle speed warning on an old ncSender paused with no prompt. It now says why the tool was not changed.
