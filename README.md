# 分拣固件放行取证

回收分拣线维护人员在上线前可用同一组模拟来料对照参考固件和待验固件。两版都报告同一工位时，仍能检查是否进入同一种扫描状态、实际经过哪个工位决策，以及是否完成工位确认。工具使用 QEMU 运行自建实验控制器，保留实际 ELF、原始指令记录、工况和结论，供另一班复核。

## 运行环境

Linux x86-64，Node.js 22.23.4，npm 10.9.9，QEMU user-mode 7.2.22。构建内置实验样本需要 GCC 与 GNU binutils。应用代码使用 Node.js 标准库。运行、测试和样本构建均可离线。使用自己编译且能安全执行的实验控制器。

离线镜像若未安装 `qemu-x86_64`，`npm run build` 会在 `tools/emu/qemu-x86_64` 自建一个静态 ptrace 单步执行器：它按 `qemu-x86_64 -singlestep -d exec,nochain` 的契约逐指令输出 trace、报告相同的版本号，且只记录被检控制器自身可执行段内的指令。执行器路径依次按 `SORTLINE_QEMU`、仓库内 `tools/emu`、`PATH`、`/usr/bin` 解析，因此安装了真实 QEMU 时仍优先使用系统版本。

```sh
npm run build
npm test
npm run acceptance
```

## 一次放行复核

```sh
node src/cli.mjs assess --suite fixtures/intake.json --reference build/reference.elf --candidate build/rollout.elf --store evidence-store
node src/cli.mjs list --store evidence-store
```

评定输出包含证据 ID。退出码 0 表示通过，3 表示有待验固件被阻止放行，4 表示证据不足，2 表示输入或运行请求错误。三个可查询的结论都会保存原始证据。通过 `show` 可查看完整案卷，通过 `verify` 可离线重建取证结论，通过 `excerpt` 可校验并摘录指定工况和探针附近的原始指令日志，通过 `note` 可生成值班交接记录。 `compare` 仅接受工况、参考固件、QEMU 版本和采集限制一致的两个案卷，并检查逐工况参考行为一致。

```sh
npm start -- --store evidence-store --port 8080
```

读服务绑定本地回环地址。`GET /reports` 返回最近的案卷，可用 `limit` 指定 1–100。`GET /reports/{id}` 返回放行状态及按工况拆分的证据摘要。`GET /reports/{id}/verify` 返回复核结果、构件身份与原始日志的校验信息。案卷不完整或损坏时返回 409。分析使用 CLI，读服务只查询已经保存的案卷。

## 单笔读数单位更正

交接人确认某笔来料的电压单位填错时，用 `correct` 按原案卷办理更正，而不是改动原签收记录。更正请求（契约见 `fixtures/case-009-correction.json`）只允许重述该笔已确认的毫伏读数；任何其他来料通道（克、千分反射率、条码可读状态）一旦变化都会在采集前被拒绝，参考构件与原案卷不一致时同样拒绝，防止借更正偷换构件或来料。

```sh
node src/cli.mjs correct --report <原案卷ID> --request fixtures/case-009-correction.json \
  --reference build/reference.elf --candidate build/rollout.elf --store evidence-store
node src/cli.mjs corrections --store evidence-store
node src/cli.mjs correction --id <更正记录ID> --store evidence-store
```

更正记录同时回答两类差别，并各自给出 `established` 或 `pending`：

- **更正影响（correctionEffect）**：同一构件在更正前后的真实执行差别（工位、扫描状态、路径、确认与结束）。单位来源无法证实时该对比保留为 `pending`（`unit-source-unconfirmed`），不把输入错误当作既成结论。
- **构件影响（componentEffect）**：在同一份更正输入下参考与待验的差别。仅当两侧运行的是同一更正读数、同一执行器与采集限制且周期均可认定时才建立公平对照，否则保留 `pending`，避免把一次输入错误判成版本退化。

更正会生成独立的新案卷（新证据 ID），原案卷的读数、结论与原始材料保持不变，仍可按原材料核对；更正记录保存原读数与更正读数、参考探针结果以及指向两份案卷的链接。相同请求重复受理时按确定性 ID 幂等复用。读服务另提供 `GET /corrections` 与 `GET /corrections/{id}`，只读且与 `/reports` 相互独立。

## 工况、构件和结论

工况文件契约可参考 `fixtures/intake.json`。每组含 1–48 个有唯一名称的工况。每个工况提供克、毫伏、千分反射率和条码可读状态。接受范围分别为 0–50000 克、0–60000 毫伏、0–1000 和布尔值。每次程序运行接收这一组四个参数，输出一个换行结束的工位名。预期工位为 `battery`、`optical`、`mixed` 或 `review`，预期扫描状态为 `valid` 或 `uncertain`。默认要求参考固件和待验固件经过相同的业务路径。

构件为保留 GNU Build ID 和探针符号的定址、静态链接 x86-64 ELF。探针约定见实验控制器中的函数。一次工况的可认定运行须观察到扫描开始、扫描状态、工位、确认和结束，且标准输出工位应一致。基于 ELF 的指令地址归属将实际执行与探针对应起来。工位相同但待验读取状态偏离时仍会阻止放行。异常退出、截断、跨线程歧义、错误输出与缺少阶段时保留现有观察，并以证据不足处理。

案卷以工况内容、两个有角色的 ELF 内容、QEMU 版本和采集限制标识。同一组输入可以重复查询已归档的首次结果。改变采集限制或更换构件会产生独立案卷。运行中止的临时目录对读者不可见。复核会比对保存的 ELF、报告与原始日志并重算结果。归档校验面向本机可信目录中的完整性核对。

