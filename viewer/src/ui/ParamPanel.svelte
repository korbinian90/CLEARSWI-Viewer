<script lang="ts">
  // Right-panel live tuning of the CLEAR-SWI recomputation. Active only when a
  // multi-echo combined magnitude AND a phase volume are loaded. Mutating any
  // control updates the bound `params`; App re-runs the pipeline reactively.
  import type {
    ProductionStatus,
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
    production = null,
    swiMagAvailable = false,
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
    /** Resolved production state (the exact tanh scale, where it came from, and
     *  whether the relaxation weight is present and non-trivial). Null when the
     *  folder carried too little of the production set. */
    production?: ProductionStatus | null;
    /** True when `_CLEAR-SWI_Mag` was exported and can be used directly. */
    swiMagAvailable?: boolean;
    /** True once a recomputed result exists and can be downloaded. */
    canSave?: boolean;
    /** Download the current recomputed volume (SWI or mIP) as NIfTI. */
    onSave?: () => void;
    params: SwiParams;
    showMip: boolean;
    showMask: boolean;
  } = $props();

  /** True when the exact production path is available AND selected. */
  const prodActive = $derived(
    !!production && production.scaleSource !== "none" && params.production,
  );

  /** The tanh scale currently in use, after the slider's multiplier. */
  const activeScale = $derived(
    production ? production.scale * (params.scaleFactor || 1) : 0,
  );

  /** The scaling strength the slider position corresponds to. `m` scales as
   *  `1/strength`, so a scale multiplier of `k` IS a strength of `s/k`. */
  const activeStrength = $derived(
    production?.strength != null
      ? production.strength / (params.scaleFactor || 1)
      : null,
  );

  /** The independent scale estimate divided by the one actually in use. 1 means
   *  the header, the reduction and the shipped mask all agree. */
  const crossCheckRatio = $derived(
    production && production.scaleCrossCheck != null && production.scale > 0
      ? production.scaleCrossCheck / production.scale
      : null,
  );

  function fmt(v: number, digits = 4): string {
    if (!Number.isFinite(v)) return "-";
    return v.toPrecision(digits);
  }

  // The panel only renders while the Recompute SWI accordion section is open, so
  // it is always the active view here; controls are live once the deferred
  // pipeline build has finished.
  const controlsDisabled = $derived(preparing);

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
      <label class="ctl checkbox">
        <input type="checkbox" bind:checked={params.softplus} />
        softplus scaling
      </label>
    </fieldset>

    {#if production && production.scaleSource !== "none"}
      <fieldset disabled={controlsDisabled}>
        <legend>Phase mask (exact)</legend>
        <label
          class="ctl checkbox"
          title="Rebuild the recon's own phase mask from the exported pre-tanh field and its tanh scale, instead of estimating the scale from the magnitude."
        >
          <input type="checkbox" bind:checked={params.production} />
          reproduce the recon's mask
        </label>

        {#if prodActive}
          <p class="prov">
            m = <b>{fmt(activeScale)}</b>
            {#if production.scaleSource === "header"}
              <span class="ok" title="Recovered from the filtered-phase series' own RescaleSlope: m = slope * 2048/3. Exact, and cross-checked against the RescaleIntercept.">from header</span>
            {:else if production.scaleSource === "shippedMask"}
              <span class="ok" title="Recovered by inverting the shipped phase mask: F/m = 1 - atanh(2y-1). No header needed.">from the shipped mask</span>
            {:else}
              <span class="warn" title="No usable RescaleSlope and no shipped mask to invert; m was rebuilt from the weighted-median reduction and a declared strength.">from reduction</span>
            {/if}
            {#if crossCheckRatio != null}
              <br />cross-check (inverted shipped mask) = {fmt(
                production.scaleCrossCheck as number,
              )}
              {#if Math.abs(crossCheckRatio - 1) > 0.05}
                <span class="warn" title="The m implied by the shipped phase mask disagrees with the one in use by more than 5%. One of the inputs is not what it claims - most often an exported mask that is not the one the recon measured its scale over.">
                  ⚠ {((crossCheckRatio - 1) * 100).toFixed(1)}% off
                </span>
              {:else}
                <span class="ok">✓ {((crossCheckRatio - 1) * 100).toFixed(2)}%</span>
              {/if}
            {/if}
            {#if production.weightedMedian != null}
              <br />weighted median = {fmt(production.weightedMedian)}
            {/if}
            <br />strength =
            {#if activeStrength != null}
              <b>{fmt(activeStrength, 3)}</b>
              {#if production.strengthSource === "recovered"}
                <span class="ok" title="Recovered by inverting the header's m against the weighted median measured from the exported volumes; no out-of-band value needed.">recovered</span>
              {:else}
                <span class="ok">declared</span>
              {/if}
              ({production.convention === "julia" ? "Julia" : "ICE scaling strength"})
            {:else}
              <span class="warn" title="The strength could not be recovered, so the slider is anchored on the shipped m and reads as a relative multiplier only.">unknown - slider is relative to the protocol</span>
            {/if}
          </p>

          <label class="ctl slider">
            Scale ×
            <input
              type="range"
              min="0.25"
              max="4"
              step="0.05"
              bind:value={params.scaleFactor}
              title="Multiplier on the recon's own tanh scale m. 1 = exactly as shipped; below 1 darkens (equivalent to a higher strength), above 1 lightens."
            />
            <input
              type="number"
              class="num"
              min="0.05"
              max="10"
              step="0.05"
              bind:value={params.scaleFactor}
              aria-label="tanh scale multiplier"
            />
          </label>
          {#if params.scaleFactor !== 1}
            <button class="reset" onclick={() => (params.scaleFactor = 1)}>
              reset to the shipped scale
            </button>
          {/if}

          {#if production.hasRelaxWeight}
            <label
              class="ctl checkbox"
              title="Blend the mask back toward the neutral tissue level f0 = (1+tanh 1)/2 wherever the exported weight says the phase cannot be trusted: f = f0 + w*(f - f0)."
            >
              <input type="checkbox" bind:checked={params.relax} />
              soft relaxation
              {#if !production.relaxActive}
                <span class="subtle" title="The exported weight is 1 everywhere, so the blend is the identity on this dataset.">(w ≡ 1 here)</span>
              {/if}
            </label>
            {#if params.relax}
              <label class="ctl slider">
                Amount
                <input
                  type="range"
                  min="0"
                  max="2"
                  step="0.05"
                  bind:value={params.relaxGain}
                  title="How far the exported weight is taken. 1 = exactly the recon's blend; 0 = no relaxation; above 1 extrapolates beyond it."
                />
                <span class="value">{params.relaxGain.toFixed(2)}</span>
              </label>
            {/if}
          {:else}
            <p class="subhint">
              No relaxation weight exported. CLEAR-SWI.jl has no
              relaxation at all, so a Julia-sourced set reproduces the stock tanh
              mask only.
            </p>
          {/if}

          {#if production.hasDisplayMask}
            <label
              class="ctl checkbox"
              title="Force the mask to the neutral 1.0 outside the display mask, so out-of-brain phase does not modulate the SWI background."
            >
              <input type="checkbox" bind:checked={params.neutralOutside} />
              neutral outside the brain mask
            </label>
          {/if}

          {#if swiMagAvailable}
            <label
              class="ctl checkbox"
              title="Multiply the mask onto the exported _CLEAR-SWI_Mag instead of recombining the per-echo magnitudes."
            >
              <input type="checkbox" bind:checked={params.useExportedSwiMag} />
              use the exported CLEAR-SWI_Mag
            </label>
          {/if}

          <label class="ctl checkbox">
            <input type="checkbox" bind:checked={showMask} />
            view the phase mask itself
          </label>
        {/if}
      </fieldset>
    {/if}

    {#if !prodActive}
      <fieldset disabled={controlsDisabled}>
        <legend>Phase (estimated scale)</legend>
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
        {/if}
        <label class="ctl">
          Scaling type
          <select bind:value={params.phaseType}>
            {#each PHASE_TYPES as o}
              <option value={o.value}>{o.label}</option>
            {/each}
          </select>
        </label>
        {#if !production || production.scaleSource === "none"}
          <p class="subhint">
            The tanh scale is estimated from the magnitude here, not read from the
            recon. Export the voxelquality and estimator mask
            alongside the filtered phase to reproduce the shipped
            mask exactly.
          </p>
        {/if}
      </fieldset>
    {/if}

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
  .prov {
    margin: 0.3rem 0 0.5rem;
    padding: 0.35rem 0.5rem;
    background: #1a1a1e;
    border: 1px solid #2c2c33;
    border-radius: 4px;
    color: #aaa;
    font-size: 0.72rem;
    line-height: 1.6;
    font-variant-numeric: tabular-nums;
  }
  .prov .ok {
    color: #5bbf7b;
    white-space: nowrap;
  }
  .prov .warn {
    color: #e0b341;
  }
  .subtle {
    color: #777;
    font-size: 0.9em;
  }
  .reset {
    display: block;
    margin: -0.1rem 0 0.5rem auto;
    padding: 0.15rem 0.45rem;
    background: #202024;
    color: #9db8e0;
    border: 1px solid #2c2c33;
    border-radius: 4px;
    font: inherit;
    font-size: 0.7rem;
    cursor: pointer;
  }
  .reset:hover {
    background: #26262c;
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
