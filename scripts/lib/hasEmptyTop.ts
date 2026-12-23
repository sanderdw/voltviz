import type { Page } from 'playwright';

/**
 * True when the top row of a capture shows only the app's own background (#121212) and the bottom
 * row does not: the visualizer did not fill the picture. Three previews of 0.52.0 had such a bar,
 * as high as the header. A visualizer that is this dark itself (VU Meter) has it in both rows.
 */
export async function hasEmptyTop(page: Page, jpeg: Buffer): Promise<boolean> {
  return page.evaluate(async base64 => {
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    const context = new OffscreenCanvas(image.width, image.height).getContext('2d')!;
    context.drawImage(image, 0, 0);
    // JPEG compression can move a value by a step or two
    const isBackground = (y: number) => context.getImageData(0, y, image.width, 1).data
      .every((value, i) => i % 4 === 3 || Math.abs(value - 0x12) <= 2);
    return isBackground(0) && !isBackground(image.height - 1);
  }, jpeg.toString('base64'));
}
