// 浏览器端 JS 的宽松 DOM 声明：这些属性在运行时只出现在 HTMLElement/SVGElement 上。
// 为保持 checkJs 可用、又不逐个重写 300+ 处调用，这里做最小全局放宽。
interface Element {
	dataset: DOMStringMap;
	disabled: boolean;
	open: boolean;
	offsetWidth: number;
	elements: HTMLFormControlsCollection;
	style: CSSStyleDeclaration;
}
interface EventTarget {
	closest(selector: string): Element | null;
}
interface Window {
	__wsPerfLog?: number[];
}
