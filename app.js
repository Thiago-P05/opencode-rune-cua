// The app half: once per process. It owns the overlay sidecar and the halo's state, so two windows
// share one halo. Server events only reach window halves; each window reports the calls it hears
// through the `opencode-rune-cua` contract and draws the state published there.

const plugin = require("@opencode/plugin");
const Overlay = require("./overlay");

module.exports = plugin.defineApp((ctx) => {
	const contracts = ctx.GetService("Contracts");
	const prefs = ctx.GetService("Store").Value("prefs", Overlay.DEFAULTS);

	function publish(state) {
		contracts.Provide(Overlay.CONTRACT, {
			data: state,
			begin: engine.begin,
			touch: engine.touch,
			settle: engine.settle,
			fail: engine.fail,
			hide: engine.hide,
			ended: engine.ended,
			stop: engine.stop,
			configure: engine.configure,
		});
	}

	const engine = Overlay.create({
		app: ctx.GetService("App"),
		process: ctx.GetService("Process"),
		settings: () => Overlay.look(prefs.Get()),
		publish: publish,
	});
	publish(engine.state());

	ctx.Disposing.Connect(() => {
		engine.dispose();
	});
});