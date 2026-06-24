<script lang="ts">
  // Right-panel live tuning of the CLEAR-SWI recomputation. Active only when a
  // multi-echo combined magnitude AND a phase volume are loaded. Mutating any
  // control updates the bound `params`; App re-runs the pipeline reactively.
  import type {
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
    canSave = false,
    onSave,
    params = $bindable(),
    showMip = $bindable(false),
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
    /** True once a recomputed result exists and can be downloaded. */
    canSave?: boolean;
    /** Download the current recomputed volume (SWI or mIP) as NIfTI. */
    onSave?: () => void;
    params: SwiParams;
    showMip: boolean;
  } = $props();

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
      {/if}
      <label class="ctl">
        Scaling type
        <select bind:value={params.phaseType}>
          {#each PHASE_TYPES as o}
            <option value={o.value}>{o.label}</option>
          {/each}
        </select>
      </label>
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
