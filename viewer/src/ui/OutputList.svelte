<script lang="ts">
  // Left-panel list of CLEAR-SWI outputs. Renders the full known catalogue:
  // outputs present in the loaded folder are clickable (click to display),
  // outputs that are absent are greyed out with a hint explaining which
  // acquisition they need. NIfTI files that matched no known postfix are listed
  // under "Other".
  //
  // The SWI itself is what nearly every session is opened for, so it is lifted
  // out of its group and pinned at the top as a single always-visible row. The
  // rest are grouped into sections that start collapsed: the full catalogue runs
  // to ~30 entries, and showing it expanded pushed the recompute controls and
  // the ROI stats off the bottom of the panel. A collapsed header still carries
  // the count of what is present, so nothing has to be opened to see whether a
  // group holds anything.
  import type { OutputKind, ClassifiedOutput } from "../ingest/classify";

  let {
    catalog,
    groups,
    presentIds,
    unmatched,
    selectedKey = $bindable(null),
  }: {
    catalog: OutputKind[];
    groups: string[];
    /** Catalogue ids that are present in the loaded folder. */
    presentIds: Set<string>;
    /** NIfTI files that matched no catalogue kind. */
    unmatched: ClassifiedOutput[];
    /** Currently displayed item: a kind id, or `other:<stem>`. */
    selectedKey: string | null;
  } = $props();

  /** The one output pinned above the groups rather than listed inside one. */
  const FEATURED_ID = "clearswi";
  const OTHER_GROUP = "Other";

  const featured = $derived(catalog.find((k) => k.id === FEATURED_ID) ?? null);

  function kindsInGroup(group: string): OutputKind[] {
    return catalog.filter((k) => k.group === group && k.id !== FEATURED_ID);
  }

  /** Groups that still have entries once the featured output is lifted out. */
  const shownGroups = $derived(groups.filter((g) => kindsInGroup(g).length > 0));

  /** Open/closed per group. Absent = closed, so every group starts collapsed. */
  let openGroups = $state<Record<string, boolean>>({});

  function presentCount(group: string): number {
    return kindsInGroup(group).filter((k) => presentIds.has(k.id)).length;
  }

  /** The group a key lives in, so a selection made outside this list (the
   *  default selection after a folder loads) is never hidden inside a collapsed
   *  section. Only reveals; collapsing afterwards still sticks. */
  function groupOf(key: string | null): string | null {
    if (!key) return null;
    if (key.startsWith("other:")) return OTHER_GROUP;
    if (key === FEATURED_ID) return null;
    return catalog.find((k) => k.id === key)?.group ?? null;
  }

  $effect(() => {
    const g = groupOf(selectedKey);
    if (g && !openGroups[g]) openGroups[g] = true;
  });
</script>

<div class="output-list">
  {#if featured}
    {@const present = presentIds.has(featured.id)}
    <button
      type="button"
      class="row featured"
      class:active={selectedKey === featured.id}
      class:absent={!present}
      disabled={!present}
      onclick={() => (selectedKey = featured.id)}
      title={present
        ? "Display this output"
        : featured.requirement ?? "Not present in this folder"}
    >
      <span class="dot" data-role={featured.role}></span>
      <span class="label">{featured.label}</span>
    </button>
  {/if}

  {#each shownGroups as group}
    {@const n = presentCount(group)}
    <details class="group" bind:open={openGroups[group]}>
      <summary>
        <span class="chevron" aria-hidden="true">▸</span>
        <span class="group-name">{group}</span>
        <span class="count" class:none={n === 0}>{n}</span>
      </summary>
      <ul>
        {#each kindsInGroup(group) as kind}
          {@const present = presentIds.has(kind.id)}
          <li>
            <button
              type="button"
              class="row"
              class:active={selectedKey === kind.id}
              class:absent={!present}
              disabled={!present}
              onclick={() => (selectedKey = kind.id)}
              title={present ? "Display this output" : kind.requirement ?? "Not present"}
            >
              <span class="dot" data-role={kind.role}></span>
              <span class="label">{kind.label}</span>
              {#if !present && kind.requirement}
                <span class="req">{kind.requirement}</span>
              {/if}
            </button>
          </li>
        {/each}
      </ul>
    </details>
  {/each}

  {#if unmatched.length > 0}
    <details class="group" bind:open={openGroups[OTHER_GROUP]}>
      <summary>
        <span class="chevron" aria-hidden="true">▸</span>
        <span class="group-name">{OTHER_GROUP}</span>
        <span class="count">{unmatched.length}</span>
      </summary>
      <ul>
        {#each unmatched as item}
          {@const key = `other:${item.stem}`}
          <li>
            <button
              type="button"
              class="row"
              class:active={selectedKey === key}
              onclick={() => (selectedKey = key)}
              title={item.file.name}
            >
              <span class="dot" data-role="magnitude"></span>
              <span class="label">{item.stem}</span>
            </button>
          </li>
        {/each}
      </ul>
    </details>
  {/if}
</div>

<style>
  .output-list {
    font-size: 0.85rem;
  }
  .group {
    margin-bottom: 0.25rem;
  }
  summary {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    cursor: pointer;
    padding: 0.22rem 0.3rem;
    border-radius: 4px;
    font-size: 0.72rem;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: #8ab4f8;
    user-select: none;
    list-style: none; /* hide the native marker; the chevron below replaces it */
  }
  summary::-webkit-details-marker {
    display: none;
  }
  summary:hover {
    background: #202024;
  }
  summary:focus-visible {
    outline: 1px solid #5a86c2;
    outline-offset: 1px;
  }
  .chevron {
    flex: 0 0 auto;
    font-size: 0.65rem;
    color: #6a7a90;
    transition: transform 0.12s ease;
  }
  .group[open] .chevron {
    transform: rotate(90deg);
  }
  .group-name {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* How many of the group's outputs the loaded folder actually has, so a
     collapsed group still says whether it is worth opening. */
  .count {
    flex: 0 0 auto;
    font-size: 0.66rem;
    letter-spacing: 0;
    color: #9aa7b8;
    background: #23232a;
    border-radius: 999px;
    padding: 0.02rem 0.34rem;
    min-width: 1.1em;
    text-align: center;
  }
  .count.none {
    color: #55555e;
    background: #1c1c20;
  }
  .group > ul {
    margin: 0.15rem 0 0.5rem;
  }
  /* The SWI itself: pinned above the groups, so give it a little more presence
     than a row inside one. */
  .featured {
    margin-bottom: 0.55rem;
    padding: 0.42rem 0.5rem;
    font-weight: 600;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  li {
    margin: 0.1rem 0;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    width: 100%;
    text-align: left;
    background: #202024;
    color: #ddd;
    border: 1px solid #2c2c33;
    border-radius: 5px;
    padding: 0.3rem 0.5rem;
    font: inherit;
    cursor: pointer;
  }
  .row:hover:not(:disabled) {
    border-color: #4a4a55;
    background: #25252b;
  }
  .row.active {
    background: #2b3550;
    border-color: #5a86c2;
    color: #fff;
  }
  .row.absent {
    color: #5c5c64;
    background: #1a1a1d;
    cursor: not-allowed;
  }
  .label {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .req {
    font-size: 0.68rem;
    color: #777;
    font-style: italic;
  }
  .dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    flex: 0 0 auto;
    background: #888;
  }
  /* Role colour cue: magnitude/swi grayscale, phase magenta, quantitative
     teal, field map amber, mask slate. */
  .dot[data-role="magnitude"],
  .dot[data-role="swi"],
  .dot[data-role="mip"] {
    background: #bbb;
  }
  .dot[data-role="phase"] {
    background: #c678dd;
  }
  .dot[data-role="quantitative"] {
    background: #2ec4b6;
  }
  .dot[data-role="fieldmap"] {
    background: #e0b341;
  }
  .dot[data-role="mask"] {
    background: #5a86c2;
  }
  .row.absent .dot {
    background: #3a3a40;
  }
</style>
