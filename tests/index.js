// Node 24（本机 v24.22.2）的 `node --test <目录>` 不再展开目录，会把目录当模块加载并报
// "Cannot find module .../tests"。这个 shim 让 SPEC/任务书里的 `node --test tests/` 直接可用，
// 等价于 `node --test 'tests/**/*.test.mjs'`（结果与用例数完全一致）。
// 注意：不要在这里写测试，只做入口聚合；测试文件保持 *.test.mjs。
// 依赖根 package.json 的 "type": "module"，因此用静态 import（测试在模块求值阶段同步注册）。
import './e2e.test.mjs';
import './xss-static.test.mjs';
import './v11.test.mjs';
import './v12.test.mjs';
import './v13.test.mjs';
import './v14.test.mjs';
import './v15.test.mjs';
