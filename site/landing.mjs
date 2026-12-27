/** The landing page's main content. `handoff` is the setup prompt block it shares with the docs home. */
export const landing = (handoff) => `<main id="main">
<section class="hero">
  <div class="hero-copy">
    <h1>Reproducible game capture</h1>
    <p class="lede">Cappy connects your coding agent to OBS and the game you're building. Your agent can record a scene, then record the same scene again after every change.</p>
    ${handoff}
    <a class="install" href="https://www.npmjs.com/package/@uppercut-labs/cappy"><code>npm i -D @uppercut-labs/cappy</code></a>
  </div>
  <figure class="mascot"><img src="/cappy/assets/cappy-transparent.png" alt="Cappy, a movie camera in a purple cap, leaning on a purple C" width="1254" height="1254"></figure>
</section>
<section class="example" aria-labelledby="example-title">
  <h2 id="example-title">Example capture</h2>
  <p>One command started this Godot game, played the fight and recorded it through OBS.</p>
  <pre><code><span>npx cappy run hero_duel</span> <span>--param rival=strider</span> <span>--param stairs=true</span> <span>--preset duel</span></code></pre>
  <video controls muted playsinline preload="metadata" width="1280" height="720" poster="/cappy/assets/capture/duel-poster.jpg" aria-label="A swordfighter knocks down a yellow robot in a stone hall, then climbs the stairs"><source src="/cappy/assets/capture/duel.mp4" type="video/mp4"></video>
  <p>The game tells Cappy when a hit lands or a fighter falls. Cappy used those moments to cut a clip and a still from the same recording.</p>
  <div class="cuts">
    <figure><video controls muted playsinline preload="metadata" width="960" height="540" poster="/cappy/assets/capture/duel-knockdown-poster.jpg" aria-label="The robot is hit and falls"><source src="/cappy/assets/capture/duel-knockdown.mp4" type="video/mp4"></video><figcaption>Clip of the knockdown</figcaption></figure>
    <figure><img src="/cappy/assets/capture/duel-contact.jpg" width="960" height="540" alt="The swordfighter swings at the robot" loading="lazy"><figcaption>Still of the first hit</figcaption></figure>
  </div>
</section>
<section class="steps" aria-labelledby="steps-title">
  <h2 id="steps-title">How it works</h2>
  <ol>
    <li><h3>Connect your game</h3><p>Add the Godot 4 addon, or a short Node script for another engine or an emulator. The setup prompt walks your agent through it.</p></li>
    <li><h3>Record a scene</h3><p>Cappy starts the game, records it through OBS and checks that the video isn't black, frozen or silent. You can also play the game yourself and record that.</p></li>
    <li><h3>Compare a new build</h3><p>Play the same scene or session on two builds. Cappy makes a side-by-side video that shows what changed.</p></li>
  </ol>
</section>
<section class="interfaces" aria-labelledby="interfaces-title">
  <h2 id="interfaces-title">Connect your agent</h2>
  <article><h3>Skill</h3><div><p>Teaches your agent to set up Cappy and run captures. It comes with the npm package.</p><a href="https://docs.uppercut-labs.com/cappy/skill/">Install the skill</a></div></article>
  <article><h3>MCP</h3><div><p>The local server gives your agent tools to record, replay and compare on your computer.</p><a href="https://docs.uppercut-labs.com/cappy/mcp/">Set up the local server</a><p class="hosted">The hosted server has the setup guides and needs no install.</p><div class="endpoint"><code>https://cappy.uppercut-labs.com/mcp</code><button class="small" data-copy="endpoint">Copy URL</button></div></div></article>
  <article><h3>Command line</h3><div><p>Run captures yourself or from a script. Start by checking that your game, OBS and FFmpeg are ready.</p><code>npx @uppercut-labs/cappy doctor</code><a href="https://docs.uppercut-labs.com/cappy/cli/">CLI reference</a></div></article>
</section>
<section class="workflow">
  <h2>What you need</h2>
  <div><p>A Mac or Windows PC with Node.js 24 or newer, OBS Studio 28 or newer, and FFmpeg. Recording through OBS on Linux hasn't been tested.</p><a href="https://docs.uppercut-labs.com/cappy/getting-started/">Make your first capture</a></div>
</section>
</main>`;
