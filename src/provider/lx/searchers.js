// 五大平台的搜索实现。

const searchers = {
	kg: require('./search/kg').search,
	kw: require('./search/kw').search,
	tx: require('./search/tx').search,
	mg: require('./search/mg').search,
	wy: require('./search/wy').search,
}

module.exports = searchers
