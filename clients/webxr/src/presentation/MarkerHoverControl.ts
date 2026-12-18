import { ARM_PANEL_STYLE } from "@dimos-ar-client/presentation/ControlPanelPresentation";
import { DIMOS_AR_DESIGN } from "./DimOSARDesign";
import { UI_FONT_SEMIBOLD } from "./SceneResources";
import { SurfaceButton } from "./SurfaceButton";

export function markerControlButton(text: string, width: number): SurfaceButton {
  const button = new SurfaceButton({
    text,
    font: UI_FONT_SEMIBOLD,
    width,
    height: ARM_PANEL_STYLE.buttonHeightM,
    fontSize: ARM_PANEL_STYLE.buttonFontM / ARM_PANEL_STYLE.buttonHeightM,
    opacity: 1,
    backgroundColor: DIMOS_AR_DESIGN.colors.control,
  });
  button.isRoot = true;
  button.renderOrder = 62;
  return button;
}
