<script lang="ts">
  // Right-panel live tuning of the CLEAR-SWI recomputation. Active only when a
  // multi-echo combined magnitude AND a phase volume are loaded. Mutating any
  // control updates the bound `params`; App re-runs the pipeline reactively.
  import { RELAXATION_WIP } from "../processing/swi";
  import type {
    ProductionStatus,
    RelaxationMode,
    SwiParams,
    MagCombine,
    PhaseScalingType,
  } from "../processing/swi";

  let {
    enabled,
    preparing = false,
    nt,
    magLabel,
    phaseLabel,
    phaseIsFiltered = false,
    sensitivityAvailable = false,
    exportedMagAvailable = false,
    production = null,
    canSave = false,
    onSave,
    params = $bindable(),
    showMip = $bindable(false),
    showMask = $bindable(false),
  }: {
    /** True when both a magnitude and a phase input are available. */
    enabled: boolean;
    /** True while the deferred 4D parse / pipeline build is running. */
    preparing?: boolean;
    /** Echo count of the magnitude input (for the echo dropdown). */
    nt: number;
    magLabel: string | null;
    phaseLabel: string | null;
    /** True when the mask is built from the pre-tanh high-pass-filtered phase
     *  (reproduces the recon); false when falling back to the raw combined
     *  phase, where the tanh mask is only an approximation. */
    phaseIsFiltered?: boolean;
    /** True once a coil-sensitivity field has been recovered (enables the
     *  sensitivity-correction toggle). */
    sensitivityAvailable?: boolean;
    /** True when the recon exported its own combined, sensitivity-corrected
     *  magnitude, so it can be used verbatim instead of rebuilt from echoes. */
    exportedMagAvailable?: boolean;
    /** Resolved production state: the recon's own tanh scale and whether the
     *  soft-relaxation weight was exported. Null when the folder carried too
     *  little of it, in which case the scale is estimated from the magnitude
     *  and the relaxation is unavailable. */
    production?: ProductionStatus | null;
    /** True once a recomputed result exists and can be downloaded. */
    canSave?: boolean;
    /** Download the current recomputed volume (SWI or mIP) as NIfTI. */
    onSave?: () => void;
    params: SwiParams;
    showMip: boolean;
    showMask: boolean;
  } = $props();

  /** True when the recon's own tanh scale was recoverable, so the mask is the
   *  recon's rather than an estimate from the magnitude. */
  const exactScale = $derived(!!production && production.scaleSource !== "none");

  /** The soft relaxation needs an exported weight of some kind; without one the
   *  control is hidden rather than shown doing nothing. */
  const relaxAvailable = $derived(
    exactScale &&
      !!(
        production?.hasRelaxWeight ||
        production?.hasPhaseTrustWeight ||
        production?.canVqShell
      ),
  );

  /** The viewer-only method needs only the mask and a reliability term, so it is
   *  available on folders where the ICE modes are not. */
  const vqShellAvailable = $derived(!!production?.canVqShell);
  const iceAvailable = $derived(
    !!(production?.hasRelaxWeight || production?.hasPhaseTrustWeight),
  );
  const usingShell = $derived(params.relaxMethod === "vqShell");

  /** The magnitude-gate switch is only meaningful when the export carries both
   *  forms of the weight. */
  const gateSwitchable = $derived(
    !!(production?.hasMagnitudeGate && production?.canDisableMagnitudeGate),
  );
  /** With the gate off the preview matches no ICE setting - ICE always applies
   *  it - so the wipParam claim has to be withdrawn, exactly as it is for the
   *  viewer-only shell method. */
  const transfersToIce = $derived(!usingShell && params.magnitudeGate);

  /** The three configurations worth comparing side by side. Balanced without the
   *  magnitude gate is a combination of two controls, but it is worth comparing
   *  directly, so it gets its own button rather than being
   *  something a reader has to remember to assemble. */
  type Preset = { id: string; label: string; title: string; apply: () => void };
  const PRESETS: Preset[] = [
    {
      id: "balanced",
      label: "Balanced",
      title: "ICE's default. relaxation mode = 2, transfers to the scanner.",
      apply: () => {
        params.relaxMethod = "ice";
        params.relaxation = "balanced";
        params.magnitudeGate = true;
      },
    },
    {
      id: "nogate",
      label: "No mag gate",
      title:
        "ICE Balanced with the magnitude gate dropped. No ICE setting reproduces it.",
      apply: () => {
        params.relaxMethod = "ice";
        params.relaxation = "balanced";
        params.magnitudeGate = false;
      },
    },
    {
      id: "shell",
      label: "VQ shell",
      title: "The viewer-only shell method. No wipParam.",
      apply: () => {
        params.relaxMethod = "vqShell";
      },
    },
  ];
  /** Which preset the current controls correspond to, if any. */
  const activePreset = $derived(
    usingShell
      ? "shell"
      : params.relaxation === "balanced"
        ? params.magnitudeGate
          ? "balanced"
          : "nogate"
        : "",
  );
  const presetAvailable = (id: string) =>
    id === "shell" ? vqShellAvailable : id === "nogate" ? gateSwitchable : iceAvailable;

  /** "Strong" is the ungated weight, so it needs the ungated weight. ICE does not
   *  export it yet; without it the option stays visible but disabled, because
   *  silently substituting the gated weight would be a different image wearing
   *  the wrong label. */
  const strongAvailable = $derived(!!production?.hasPhaseTrustWeight);

  /** "Extended" needs the two terms of the weight separately (the max that
   *  combines them cannot be undone) AND a source run that did not already
   *  extent-gate them. */
  const extendedAvailable = $derived(!!production?.canExtend);

  const modeAvailable = (m: RelaxationMode) =>
    m === "strong" ? strongAvailable : m === "extended" ? extendedAvailable : true;

  /** The checkbox is the primary control; the mode selector only appears once it
   *  is on. This remembers which mode to restore, so ticking the box back on
   *  does not silently drop the user's choice. */
  let lastMode = $state<Exclude<RelaxationMode, "off">>("balanced");
  const relaxOn = $derived(params.relaxation !== "off");
  function toggleRelax(on: boolean) {
    if (on) {
      params.relaxation = modeAvailable(lastMode) ? lastMode : "balanced";
    } else {
      if (params.relaxation !== "off") {
        lastMode = params.relaxation as Exclude<RelaxationMode, "off">;
      }
      params.relaxation = "off";
    }
  }

  const RELAXATIONS: { value: RelaxationMode; label: string; hint: string }[] = [
    {
      value: "balanced",
      label: "Balanced (default)",
      hint:
        "Relax the mask toward the neutral tissue level only where the darkness is " +
        "spatially extended, so veins and microbleeds stay dark. ICE's default.",
    },
    {
      value: "strong",
      label: "Strong",
      hint:
        "The same weighting without the clustering gate: more artifact removal, " +
        "measurably less contrast on small round findings.",
    },
    {
      value: "extended",
      label: "Extended shell (experimental)",
      hint:
        "As Balanced, but the magnitude gate is stood down where the low-signal " +
        "region is itself extended - which is what pins the dark border shell. " +
        "This WEAKENS the protection of focal low-signal findings such as " +
        "microbleeds, by design, and is unvalidated on cases that have them.",
    },
  ];


  /** The strength slider is in CLEAR-SWI.jl units (0..10); ICE's scaling strength is
   *  ten times that, and the ICE number is the one a user takes to the scanner. */
  const iceStrength = $derived(Math.round(params.phaseStrength * 10));
  /** Balanced is re-derived at the current strength only when the ungated weight
   *  is available. Otherwise it is the weight the recon exported, which was
   *  computed against the mask at ITS strength and drifts as the slider moves. */
  const balancedIsStale = $derived(
    params.relaxation === "balanced" &&
      !production?.hasPhaseTrustWeight &&
      production?.strength != null &&
      Math.abs(iceStrength - production.strength) > 0.5,
  );

  // The panel only renders while the Recompute SWI accordion section is open, so
  // it is always the active view here; controls are live once the deferred
  // pipeline build has finished.
  const controlsDisabled = $derived(preparing);

  /** The magnitude is the recon's own, so the echo-combination controls and the
   *  sensitivity checkbox describe a step that is already baked in. */
  const usingExportedMag = $derived(
    exportedMagAvailable && params.magSource === "exported",
  );

  const MAG_COMBINE: { value: MagCombine; label: string }[] = [
    { value: "SNR", label: "SNR (RSS)" },
    { value: "average", label: "Average" },
    { value: "last", label: "Last echo" },
    { value: "echo", label: "Specific echo" },
  ];

  const PHASE_TYPES: { value: PhaseScalingType; label: string }[] = [
    { value: "tanh", label: "tanh" },
    { value: "negativetanh", label: "negative tanh" },
    { value: "positive", label: "positive" },
    { value: "negative", label: "negative" },
    { value: "triangular", label: "triangular" },
  ];
</script>

<div class="param-panel" class:disabled={!enabled}>
  {#if !enabled}
    <p class="hint">
      Load a multi-echo combined magnitude (<code>_Aspire_M</code> /
      <code>_Vrc_M</code>) and a combined phase (<code>_Aspire_P</code> /
      <code>_Vrc_P</code>) to enable live recomputation.
    </p>
  {:else}
    <p class="inputs">
      mag: <code>{magLabel}</code> ({nt} echo{nt === 1 ? "" : "es"}) · phase:
      <code>{phaseLabel}</code>
      {#if phaseIsFiltered}<span class="ok" title="Pre-tanh high-pass-filtered phase: the tanh mask reproduces the recon's phase mask.">✓ filtered</span>
      {:else}<span class="warn" title="Raw combined phase (not high-pass filtered): the tanh mask is an approximation, not the recon's mask. Export the filtered phase for a faithful mask.">⚠ raw phase</span>{/if}
    </p>

    <button
      class="save"
      disabled={!canSave}
      onclick={() => onSave?.()}
      title="Download the current recomputed volume (SWI or mIP) as a NIfTI file"
    >
      ⤓ Save recomputed (.nii)
    </button>

    <fieldset disabled={controlsDisabled}>
      <legend>Magnitude</legend>
      {#if exportedMagAvailable}
        <label
          class="ctl"
          title="Where the combined, sensitivity-corrected magnitude comes from. The recon's own _sensitivity_corrected_mag is what ICE fed its SWI, so using it verbatim reproduces the shipped image. Rebuilding it from the per-echo magnitude assumes the two share a lineage, which is not true under PNAC."
        >
          Source
          <select bind:value={params.magSource}>
            <option value="exported">recon's corrected magnitude</option>
            <option value="echoes">recombine per echo</option>
          </select>
        </label>
      {/if}
      {#if usingExportedMag}
        <p class="subhint">
          Using the recon's own <code>_sensitivity_corrected_mag</code>, so the
          magnitude matches the shipped CLEAR-SWI exactly. Echo combination and
          the sensitivity correction are already baked into it and do not apply.
          Switch to <em>recombine per echo</em> to drive them - reliable only
          when the per-echo magnitude and <code>_EchoCombined</code> are a
          matched pair.
        </p>
      {:else}
        <label class="ctl">
          Combine
          <select bind:value={params.magCombine}>
            {#each MAG_COMBINE as o}
              <option value={o.value}>{o.label}</option>
            {/each}
          </select>
        </label>
        {#if params.magCombine === "echo"}
          <label class="ctl">
            Echo #
            <select bind:value={params.echoIndex}>
              {#each Array.from({ length: nt }, (_, i) => i) as i}
                <option value={i}>{i + 1}</option>
              {/each}
            </select>
          </label>
        {/if}
        {#if sensitivityAvailable}
          <label
            class="ctl checkbox"
            title="Divide each echo by the coil-sensitivity field recovered from _EchoCombined / _sensitivity_corrected_mag before combining, reproducing the recon's correction."
          >
            <input type="checkbox" bind:checked={params.correctSensitivity} />
            sensitivity correction
          </label>
        {/if}
      {/if}
      <label class="ctl checkbox">
        <input type="checkbox" bind:checked={params.softplus} />
        softplus scaling
      </label>
    </fieldset>

    <fieldset disabled={controlsDisabled}>
      <legend>Phase</legend>
      <label class="ctl slider">
        Strength
        <input
          type="range"
          min="0"
          max="10"
          step="0.1"
          bind:value={params.phaseStrength}
          title="0 = no phase weighting (SWI = magnitude); higher = stronger vein darkening."
        />
        <input
          type="number"
          class="num"
          min="0"
          max="10"
          step="0.1"
          bind:value={params.phaseStrength}
          aria-label="phase strength"
          title="0 = no phase weighting (SWI = magnitude); higher = stronger vein darkening."
        />
      </label>
      {#if params.phaseStrength === 0}
        <p class="subhint">Strength 0: no phase weighting (SWI = magnitude).</p>
      {:else}
        <p class="subhint">ICE <code>scaling strength = {iceStrength}</code></p>
      {/if}

      {#if relaxAvailable}
        <label
          class="ctl checkbox"
          title="Blend the phase mask back toward the neutral tissue level where the phase cannot be trusted, which is mostly the brain border. Off by default: the dark band is scan-dependent, and the correction costs contrast on punctate findings, so turn it on when the band is actually there."
        >
          <input
            type="checkbox"
            checked={relaxOn}
            onchange={(e) => toggleRelax(e.currentTarget.checked)}
          />
          reduce phase weighting at brain border
        </label>

        {#if relaxOn}
          <!-- One click per configuration, so a reader can flip between the
               three on the same image without assembling them from two
               controls and remembering which was which. -->
          <div class="seg" role="group" aria-label="border correction preset">
            {#each PRESETS as p}
              <button
                class:on={activePreset === p.id}
                disabled={!presetAvailable(p.id)}
                onclick={p.apply}
                title={p.title}
              >{p.label}</button>
            {/each}
          </div>


          {#if !usingShell}
            <label class="ctl">
              Mode
              <select bind:value={params.relaxation}>
                {#each RELAXATIONS as o}
                  <option
                    value={o.value}
                    disabled={!modeAvailable(o.value)}
                    title={o.hint}
                  >
                    {o.label}{modeAvailable(o.value) ? "" : " (needs export)"}
                  </option>
                {/each}
              </select>
            </label>
            {#if transfersToIce}
              <p class="subhint">
                ICE <code>relaxation mode = {RELAXATION_WIP[params.relaxation]}</code>
              </p>
            {/if}
          {:else}
            <label class="ctl slider">
              Strength
              <input
                type="range"
                min="0"
                max="1"
                step="0.05"
                bind:value={params.shellStrength}
                title="0 = no correction; 1 = relax fully wherever the shell is solid and the phase is untrustworthy."
              />
              <span class="value">{params.shellStrength.toFixed(2)}</span>
            </label>
            <label class="ctl slider">
              Shell
              <input
                type="range"
                min="2"
                max="30"
                step="1"
                bind:value={params.shellSizeMm}
                title="Width of the band inside the brain mask that the correction is allowed to touch. Nothing deeper can change."
              />
              <span class="value">{params.shellSizeMm} mm</span>
            </label>
            <p class="subhint warnline">
              Viewer-only - <b>no <code>wipParam</code>, does not transfer to the
              scanner</b>.
            </p>
            <p class="subhint">
              <b>The trade.</b> This clears the border better than any ICE mode
              and provably cannot touch anything deeper than the shell, but it
              costs contrast on punctate findings: voxel quality does <b>not</b>
              tell such findings from the band inside the shell, so many of
              their voxels here are fully relaxed. ICE Balanced protects them
              better, via its clustering gate, but clears less of the border.
            </p>
            <p class="subhint">
              No option can create a bright artefact: every one of them, this
              included, moves the mask only toward the neutral tissue level.
            </p>
          {/if}

          {#if gateSwitchable}
            <label
              class="ctl checkbox"
              title="The magnitude gate keeps genuinely low-signal voxels dark, which is what protects punctate findings. Unticking it drops that term and shows on the image exactly what it was holding back. No ICE setting does this."
            >
              <input type="checkbox" bind:checked={params.magnitudeGate} />
              magnitude gating
            </label>
            {#if !params.magnitudeGate}
              <p class="subhint warnline">
                Diagnostic - <b>no ICE setting does this</b>, so nothing here
                transfers to the scanner. Turning it off clears more of the dark
                border shell and costs punctate contrast in that shell.
              </p>
            {/if}
          {/if}
        {/if}

        {#if relaxOn && !usingShell && params.relaxation === "extended"}
          <p class="subhint warnline">
            Experimental. This stands down the magnitude gate over extended
            low-signal regions - the same mechanism that protects focal low-signal
            findings such as microbleeds. Unvalidated on cases that have them; it
            is a trade, not an improvement.
          </p>
        {/if}
        {#if relaxOn && !usingShell && !extendedAvailable && production?.sourceRelaxation === 4}
          <p class="subhint">
            This run already used <code>relaxation mode = 4</code>, so its exported
            magnitude term is already extent-gated and Extended cannot be layered
            on top of it. Preview it from a run that did not.
          </p>
        {/if}
        {#if relaxOn && !usingShell && balancedIsStale}
          <p class="subhint warnline">
            The exported weight was computed at <code>scaling strength = {production?.strength?.toFixed(0)}</code>,
            so away from that strength Balanced is approximate - the gate reads the
            mask, and the mask moved. Strong is strength-independent.
          </p>
        {/if}
      {/if}

      <label class="ctl">
        Scaling type
        <select bind:value={params.phaseType}>
          {#each PHASE_TYPES as o}
            <option value={o.value}>{o.label}</option>
          {/each}
        </select>
      </label>

      <label class="ctl checkbox">
        <input type="checkbox" bind:checked={showMask} />
        view the phase mask itself
      </label>

      {#if !exactScale}
        <p class="subhint">
          The tanh scale is estimated from the magnitude here, not read from the
          recon. Export the voxelquality and the estimator mask
          alongside the filtered phase to reproduce the shipped
          mask exactly, and the relaxation weight for the
          relaxation.
        </p>
      {/if}
    </fieldset>

    <fieldset disabled={controlsDisabled}>
      <legend>Projection</legend>
      <label class="ctl checkbox">
        <input type="checkbox" bind:checked={showMip} />
        show mIP
      </label>
      <label class="ctl slider">
        mIP slices
        <input type="range" min="1" max="20" step="1" bind:value={params.mipSlices} />
        <span class="value">{params.mipSlices}</span>
      </label>
    </fieldset>
  {/if}
</div>

<style>
  .param-panel {
    font-size: 0.85rem;
    color: #ddd;
  }
  .hint {
    color: #888;
    line-height: 1.5;
  }
  .inputs {
    color: #999;
    margin: 0 0 0.6rem;
    font-size: 0.78rem;
  }
  .inputs .ok {
    color: #5bbf7b;
    white-space: nowrap;
  }
  .inputs .warn {
    color: #e0b341;
    white-space: nowrap;
  }
  code {
    background: #202024;
    border: 1px solid #2c2c33;
    border-radius: 3px;
    padding: 0 0.25rem;
    font-size: 0.92em;
  }
  .save {
    display: block;
    width: 100%;
    margin: 0 0 0.7rem;
    padding: 0.4rem 0.6rem;
    background: #1e2a3a;
    color: #cfe0ff;
    border: 1px solid #2f4a6e;
    border-radius: 5px;
    font: inherit;
    cursor: pointer;
  }
  .save:hover:not(:disabled) {
    background: #26405f;
  }
  .save:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .subhint {
    margin: -0.1rem 0 0.4rem;
    color: #8a8a8a;
    font-size: 0.72rem;
  }
  .warnline {
    color: #c9a247;
  }
  .seg {
    display: flex;
    gap: 0;
    margin: 0.35rem 0 0.5rem;
  }
  .seg button {
    flex: 1;
    padding: 0.25rem 0.4rem;
    background: #202024;
    color: #bbb;
    border: 1px solid #2c2c33;
    font: inherit;
    font-size: 0.78rem;
    cursor: pointer;
  }
  .seg button:first-child {
    border-radius: 4px 0 0 4px;
  }
  .seg button:last-child {
    border-radius: 0 4px 4px 0;
    border-left: none;
  }
  .seg button.on {
    background: #26405f;
    color: #cfe0ff;
    border-color: #2f4a6e;
  }
  .seg button:disabled {
    opacity: 0.4;
    cursor: default;
  }
  fieldset {
    border: 1px solid #2c2c33;
    border-radius: 6px;
    margin: 0 0 0.7rem;
    padding: 0.5rem 0.7rem 0.7rem;
  }
  fieldset:disabled {
    opacity: 0.45;
  }
  legend {
    color: #8ab4f8;
    font-size: 0.72rem;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    padding: 0 0.3rem;
  }
  .ctl {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin: 0.4rem 0;
    color: #bbb;
  }
  .ctl.checkbox {
    gap: 0.4rem;
  }
  .ctl.slider input[type="range"] {
    flex: 1;
  }
  select {
    background: #202024;
    color: #eee;
    border: 1px solid #2c2c33;
    border-radius: 4px;
    padding: 0.2rem 0.4rem;
    font: inherit;
    flex: 1;
  }
  .value {
    font-variant-numeric: tabular-nums;
    color: #ccc;
    min-width: 2.2rem;
    text-align: right;
  }
  .num {
    width: 3.4rem;
    background: #202024;
    color: #eee;
    border: 1px solid #2c2c33;
    border-radius: 4px;
    padding: 0.2rem 0.3rem;
    font: inherit;
    font-variant-numeric: tabular-nums;
    text-align: right;
  }
</style>
