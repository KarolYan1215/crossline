"use client";

import { ScaleStep } from "../../onboarding/scale-step";

/** The scale, and back to the portrait when it is done or left. */
export function ScalePage() {
  return <ScaleStep onDone={() => location.assign("/portrait")} />;
}
