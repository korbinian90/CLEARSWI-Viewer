import { expect, test, type Page } from "@playwright/test";
import { DIMS, R2STAR, VEIN, writePhantom } from "./phantom";

const PAGE = new URL("../dist/index.html", import.meta.url).href;
const FULL_RANGE = "20.000 … 80.000 1/s";

const canvas = (page: Page) => page.locator(".brain canvas");
const caption = (page: Page) => page.locator(".colorbar-caption .range");
const shownName = (page: Page) => page.locator(".view-toolbar .name");
const toolbarSelect = (page: Page, label: string) =>
  page.locator(".view-toolbar label", { hasText: label }).locator("select");
const stat = (page: Page, key: string) =>
  page.locator(".stat", { hasText: key }).locator(".v");

/** Load the phantom folder; its SWI is shown first. */
async function openPhantom(page: Page, dir: string) {
  await page.goto(PAGE);
  await page.locator("input[type=file]").setInputFiles(writePhantom(dir));
  await expect(shownName(page)).toHaveText("gre_CLEAR-SWI");
}

/** Show the R2* map alone in the axial view. */
async function showR2star(page: Page) {
  await page.getByText("Quantitative").click();
  await page.getByRole("button", { name: "R2* map" }).click();
  await toolbarSelect(page, "View").selectOption("axial");
  await expect(caption(page)).toHaveText(FULL_RANGE);
}

/** A point of the canvas, given as fractions of its size, in page pixels. */
async function pointAt(page: Page, fx: number, fy: number) {
  const box = await canvas(page).boundingBox();
  if (!box) throw new Error("the canvas is not visible");
  return { x: box.x + box.width * fx, y: box.y + box.height * fy };
}

async function clickAt(page: Page, fx: number, fy: number) {
  const { x, y } = await pointAt(page, fx, fy);
  await page.mouse.click(x, y);
}

/** Click an in-plane voxel of the radiological axial view and read its value. */
async function valueAt(page: Page, [vx, vy]: readonly [number, number]) {
  const box = (await canvas(page).boundingBox())!;
  const voxelSize = Math.min(box.width, box.height) / DIMS[0];
  const x = 0.5 + ((DIMS[0] / 2 - vx - 0.5) * voxelSize) / box.width;
  const y = 0.5 + ((DIMS[1] / 2 - vy - 0.5) * voxelSize) / box.height;
  await clickAt(page, x, y);
  // Short, so that the caller can click again when the layout was still changing.
  await expect(stat(page, "voxel")).toHaveText(new RegExp(`^${vx}, ${vy},`), { timeout: 1_000 });
  return Number(await stat(page, "value").textContent());
}

/** RGB of the page at a point of the canvas. */
async function colourAt(page: Page, fx: number, fy: number): Promise<number[]> {
  const { x, y } = await pointAt(page, fx, fy);
  const png = await page.screenshot({ clip: { x, y, width: 1, height: 1 } });
  return page.evaluate(async (data) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const ctx = new OffscreenCanvas(1, 1).getContext("2d")!;
    ctx.drawImage(image, 0, 0);
    return [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)];
  }, png.toString("base64"));
}

test("draws a map, reads the clicked voxel and steps through slices", async ({ page }, info) => {
  await openPhantom(page, info.outputDir);
  await showR2star(page);

  // Radiological: the patient's right (+x in NIfTI) is on the left of the screen.
  await clickAt(page, 0.4, 0.3);
  await expect(stat(page, "value")).toHaveText(R2STAR.right.anterior.toFixed(3));
  await expect(stat(page, "mm")).toHaveText(/^\d/);
  await clickAt(page, 0.6, 0.7);
  await expect(stat(page, "value")).toHaveText(R2STAR.left.posterior.toFixed(3));
  await expect(stat(page, "mm")).toHaveText(/^-/);

  // Viridis runs from dark purple to yellow over the four quadrants.
  await expect.poll(() => colourAt(page, 0.45, 0.2)).toEqual([253, 231, 37]);
  await expect.poll(() => colourAt(page, 0.55, 0.8)).toEqual([68, 1, 84]);
  await page.screenshot({ path: info.outputPath("r2star.png") });

  await page.getByRole("button", { name: "RADIOLOGICAL" }).click();
  await clickAt(page, 0.4, 0.3);
  await expect(stat(page, "value")).toHaveText(R2STAR.left.anterior.toFixed(3));

  const slice = DIMS[2] / 2;
  await expect(stat(page, "voxel")).toHaveText(new RegExp(`, ${slice}$`));
  await page.mouse.wheel(0, 100);
  await expect(stat(page, "voxel")).toHaveText(new RegExp(`, ${slice + 1}$`));
});

test("the colorbar caption follows the window and the colormap", async ({ page }, info) => {
  await openPhantom(page, info.outputDir);
  await showR2star(page);
  const colormap = toolbarSelect(page, "Colormap");

  // A CT preset brings its own window, which must not replace the map's.
  await colormap.selectOption("Ct_bones");
  await expect(caption(page)).toHaveText(FULL_RANGE);

  // A label table has no continuous colorbar to caption.
  await colormap.selectOption("Freesurfer");
  await expect(caption(page)).toHaveCount(0);
  await colormap.selectOption("");
  await expect(caption(page)).toHaveText(FULL_RANGE);

  // Windowing by a right-button drag over the two right quadrants.
  const from = await pointAt(page, 0.3, 0.3);
  const to = await pointAt(page, 0.45, 0.7);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down({ button: "right" });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up({ button: "right" });
  const dragged = "40.000 … 80.000 1/s";
  await expect(caption(page)).toHaveText(dragged);

  await colormap.selectOption("Ct_bones");
  await expect(caption(page)).toHaveText(dragged);
  await page.locator("button.featured").click();
  await expect(caption(page)).toHaveCount(0);
  await page.getByRole("button", { name: "R2* map" }).click();
  await expect(caption(page)).toHaveText(dragged);

  await page.getByRole("button", { name: "Auto window" }).click();
  await expect(caption(page)).toHaveText(FULL_RANGE);
});

test("a raw phase keeps all scaling types available", async ({ page }, info) => {
  await page.goto(PAGE);
  await page
    .locator("input[type=file]")
    .setInputFiles(writePhantom(info.outputDir, { rawPhase: true }));
  await page.getByRole("button", { name: /Recompute SWI/ }).click();
  await expect(shownName(page)).toHaveText("recomputed CLEAR-SWI");
  await expect(page.locator(".param-panel .warn")).toHaveText(/raw phase/);
  const type = page.getByLabel("Scaling type");
  await expect(type.locator("option:disabled")).toHaveCount(0);
  await type.selectOption("positive");
  await expect(type).toHaveValue("positive");
  await expect(page.getByText("The mask is an approximation")).toBeVisible();
});

test("recomputes the SWI with dark veins", async ({ page }, info) => {
  await openPhantom(page, info.outputDir);
  await page.getByRole("button", { name: /Recompute SWI/ }).click();
  await expect(shownName(page)).toHaveText("recomputed CLEAR-SWI");
  await toolbarSelect(page, "View").selectOption("axial");

  // Until the recomputed volume is on screen a click still reads the loaded one,
  // which has no veins.
  await expect(async () => {
    const vein = await valueAt(page, VEIN.inside);
    const tissue = await valueAt(page, VEIN.beside);
    expect(tissue).toBeGreaterThan(0);
    expect(vein).toBeLessThan(0.1 * tissue);
  }).toPass({ timeout: 30_000 });

  // The exported phase scale fits the tanh types only.
  const types = page.getByLabel("Scaling type").locator("option:disabled");
  await expect(types).toHaveText(["positive", "negative", "triangular"]);
});
