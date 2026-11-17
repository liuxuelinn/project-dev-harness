# 恢复与等待的统一规则

本文件维护通用恢复语义；登录、造数、启动和发布的具体方法仍归各专项Skill。一次有界恢复指一轮有目标、有次数及时间预算的准备/核验过程，不是所有操作只允许调用一次，也不是必须连续失败三次。

| 已观察问题 | 下一步 | 边界 |
| --- | --- | --- |
| 可准备前置条件：未启动、未登录、缺测试数据、待测版本未部署 | 按现有授权自动准备，再从原用例/阶段断点继续 | 准备失败后核实剩余缺口，不直接建议跳过 |
| 临时故障：瞬时网络、短暂限流、启动中 | 设置有限次数和总耗时预算，退避后重试 | 使用工具给出的retry-after；耗尽预算后报告事实，不同轮清零以无限重试 |
| 确定缺口：凭据缺失、验证码来源不唯一、明确权限拒绝、工具本人确认 | 核对已有有效授权、凭据来源及合法恢复路径，报告具体缺口 | 不重复相同失败三次，不通过换工具绕过拒绝 |
| 外部写入结果unknown | 先查询原对象、操作或会话 | 查明前不重复创建、建单、付款登记、发布或发送；无写权限也可按已有只读权限核验 |
| 业务歧义、范围扩大、Schema或其他未授权动作 | 提出版本化、可审阅的最小决定 | 不将技术失败扩大为业务授权 |
| 构建/异步调用仍进行中 | 保留操作与占用，等待/核验原结果 | 不是等待用户，不发起第二次同类操作 |

负责人对外仍为executing/awaiting_user_confirmation/completed；总控队列仍用原五类镜像。准备、恢复、等待外部结果是执行原因，不新增任务状态。用例的pending/passed/failed/blocked是验证结果，不是任务管理状态。

无法自行解决时，同轮说明已核实原因、合法路径及推荐，并提出需要用户决定的具体范围；推荐人工操作前核验入口，不确定或不可用须明示。用户追问、质疑或交回代理处理后重新分流，不能只解释原因就沿用旧等待；不通过换工具绕过上层限制。多任务总控的结构化记录与Stop门禁归parallel-development-coordinator，不将总控绑定成单任务owner。

恢复事实至少包含问题类型、观察依据、已尝试动作、结果、剩余缺口、下一动作/责任人和继续条件。缺凭据等确定性问题的检查/来源核验本身就是一次有界恢复动作，不必伪造重复登录。Harness通过record-recovery记录已完成恢复动作的实际passed/failed结果，仍运行的操作只记录等待原因，不伪记failed。当前 Runtime 将任何开放的 Harness block 都投影为 awaiting_user_confirmation，没有独立外部等待状态：无需用户动作的异步或环境等待不登记block，保持executing；只有确需用户协调、决定或输入以继续当前阶段，且已有最新未消费的failed恢复记录时才用block。已有其他真实待审批或阻塞时按实际状态报告，不篡改投影或清除门禁。CLI只校验记录，不替代故障性质和授权判断。

只有确需用户决定/输入才报告等待用户；异步结果未到或仍可自动准备时保持执行并说明原因。用户明确暂停、取消或要求不再重试时立即尊重，不因本规则恢复。预算耗尽且外部条件未变不盲目重复；新条件或真实决定出现后再安排新的有界动作。

## 可重复的分流检查

`python3 <本技能>/scripts/recovery_policy.py --input <JSON文件路径或->`返回建议，不执行恢复或修改Harness。kind取precondition/transient/input_gap/unknown_result/decision/external_wait；提供真实evidence_ref、明确authorized。授权须来自当前指令或可定位的有效授权，本技能与authorized=true均不构成授权。临时故障另外提供累计attempts、max_attempts、elapsed_seconds、budget_seconds，次数含已经发生的初始尝试。默认2次、30秒只是未指定预算时的保守建议，不是新的三次复现门禁；执行者依据工具和任务选更合适的有限预算。

`external_wait` 表示原异步操作或环境条件仍在等待；默认无需用户动作。可选布尔 `user_action_required` 表示已经核实的用户协调需求；缺失时只有建议动作本身要求用户决定/输入才默认为 true。预算耗尽或report_external_gap默认不产生用户动作需求。输出 `harness_block_eligible` 和兼容字段 `record_recovery_before_block` 只有在下一步确需用户参与时才为 true，仍不能替代当前阶段停止需求和真实failed恢复记录；无需用户动作时不登记block，不因预算耗尽重置预算重试。脚本不修改任务状态；已有独立审批门禁仍按Runtime状态处理。

标准输入示例（`evidence_ref` 替换为真实观察引用，`authorized` 按实际授权填写）：

```bash
python3 <本技能>/scripts/recovery_policy.py --input - <<'JSON'
{"kind":"transient","evidence_ref":"observed:result1","authorized":true,"attempts":1,"max_attempts":2,"elapsed_seconds":3,"budget_seconds":30}
JSON
```

分类和授权由执行者根据原始事实核实。脚本不能从一个错误字符串证明缺权限，也不把authorized=true当成真实用户授权。检查通过只说明输入规则一致，不代表环境恢复或用例通过。

回归：`python3 -B <本技能>/scripts/test_recovery_policy.py`。仅验证分流行为，无真实业务动作。
