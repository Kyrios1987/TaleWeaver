// simple-mind-map（0.14.0-fix.3，MIT）没有随包发类型声明，这里给最小声明。
declare module "simple-mind-map" {
  const MindMap: any;
  export default MindMap;
}

declare module "simple-mind-map/src/plugins/Drag.js" {
  const plugin: any;
  export default plugin;
}
declare module "simple-mind-map/src/plugins/Select.js" {
  const plugin: any;
  export default plugin;
}
declare module "simple-mind-map/src/plugins/KeyboardNavigation.js" {
  const plugin: any;
  export default plugin;
}
declare module "simple-mind-map/src/plugins/RichText.js" {
  const plugin: any;
  export default plugin;
}
declare module "simple-mind-map/src/plugins/Export.js" {
  const plugin: any;
  export default plugin;
}
declare module "simple-mind-map/src/plugins/Search.js" {
  const plugin: any;
  export default plugin;
}
declare module "simple-mind-map/src/plugins/RainbowLines.js" {
  const plugin: any;
  export default plugin;
}
