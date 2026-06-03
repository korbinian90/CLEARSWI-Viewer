<script lang="ts">
  // Left-panel list of CLEAR-SWI outputs. Renders the full known catalogue
  // grouped by section: outputs present in the loaded folder are clickable
  // (click to display), outputs that are absent are greyed out with a hint
  // explaining which acquisition they need. NIfTI files that matched no known
  // postfix are listed under "Other".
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

  function kindsInGroup(group: string): OutputKind[] {
    return catalog.filter((k) => k.group === group);
  }
</script>

<div class="output-list">
  {#each groups as group}
    <section>
      <h3>{group}</h3>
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
    </section>
  {/each}

  {#if unmatched.length > 0}
    <section>
      <h3>Other</h3>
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
    </section>
  {/if}
</div>

<style>
  .output-list {
    font-size: 0.85rem;
  }
  section {
    margin-bottom: 0.9rem;
  }
  h3 {
    margin: 0 0 0.35rem;
    font-size: 0.72rem;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: #8ab4f8;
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
