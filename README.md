# 委托食品批次台账

品牌方、代工厂和门店可以分别记录办理事实，按产品批次查到当时的委托版本、标签与出货去向。数据保存在本地 SQLite 库。本服务使用约定的办理规则、人工查验资料与合成样本，可用于联调业务流程。销售地与生产地两个县的收件台还可以围绕标签与台账不一致的来件开立跨县协查单，把收货凭据、封样保管链、候选批次认定、生产资料版本核验和临时留置放在同一张协查单内核对。

## 启动

使用 Node.js 22.13 或更高版本。首次准备开发环境时按锁文件安装工具依赖。已准备的环境可直接运行：

```sh
npm run build
npm start
```

服务绑定 `127.0.0.1`，端口由 `PORT` 指定，默认 8080。数据库路径由 `COMMISSIONED_DB` 指定，默认 `var/lots.sqlite`。应将数据库及其旁文件放在服务账户私有的目录中。

通过 `COMMISSIONED_STAFF_FILE` 提供本地 JSON 数组，每条记录包含唯一的 `id`、机构编号 `org`、`role` 和至少 24 个字符的随机 `secret`，凭据由部署方生成并保管。岗位有 `registry`（登记台）、`brand`（委托方）、`plant`（生产方）、`lab`（厂内质量组）、`warehouse`（厂内库房或门店）、`regulator`（属地收件台）。属地账号的机构编号是县编号，其他岗位使用其企业或门店编号。未提供人员文件时，只开放健康检查和已有放行批次的公开追溯。

## 办理方式

所有写入走 `POST /commands/<名称>`，正文为 JSON，每条请求须带本岗位生成的 `request` 编号。重发同内容返回原回执。带 `version` 的写入基于读回的当前 `revision`。除工作日日历和报表日期外，时间字段用带毫秒的 UTC ISO 时间。查件接口以 `GET /desk/` 开头。岗位接口都需带 `Authorization: Bearer …`。

| 工作 | 写入命令和关键业务字段 | 回查 |
| --- | --- | --- |
| 登记主体与许可 | `register-party` 用 `party,type,name,address,contact,county`；`grant-permit` 用 `party,permit,categories,validFrom,validUntil`；`revoke-permit` 登记取消生效时间 `effectiveAt`；`update-contact` 变更主体地址与联系方式。 | `party/<编号>`、`compliance` |
| 委托和变更 | `propose-agreement` 指定 `agreement,plant,terms`。条款含 `product,category,brandPermit,plantPermit,validFrom,validUntil,maxUnits,metrics`。每个检验项有 `name,unit,minimum,maximum`。受托方用 `sign-agreement` 签署具体版本及 `fingerprint`。`amend-agreement` 提交新条款，`end-agreement` 终止新批次登记。 | `agreement/<编号>`、`capacity/<签署版本>`、`relationship/<签署版本>` |
| 分别申报 | `file-report` 用 `agreementVersion,sentAt,document`，退回重报加当前 `version`；属地用 `decide-report` 登记受理或退回，`set-calendar` 给 `offsetMinutes,working,holidays`。没有配置时使用北京时间和周一至周五。首次送报后保留当次计算的截止日。 | `filings`、`county-history/<委托编号>` |
| 标签核准 | `create-artwork` 指明 `artwork,agreementVersion,brand,plant,customerContact`，两个主体对象填写 `heading,name,address`。双方用 `approve-artwork` 确认同一个指纹，可用 `retire-artwork` 停用。 | `artwork/<编号>` |
| 生产和查验 | `open-lot` 登记 `lot,agreement,agreementVersion,artwork,produced,producedAt,sources`。每个来源有 `supplier,supplierLot,material,quantityGrams`。检验用 `record-inspection`，包含 `inspection,report,collectedAt,readings`，读数采用委托规定的整数单位。实贴清点用 `check-packaging`，含 `proof,printRun,artworkFingerprint,printed,applied,retained,destroyed,witnessedAt,statement`。 | `lot/<编号>`、`sources/<供方>?lot=<来源批次>`、`work` |
| 偏差整改 | 生产方或质量组用 `report-deviation` 登记 `lot,deviation,category,observedAt,observation`。生产方以 `submit-remedy` 交 `performedAt,document,summary`。品牌方在 `review-remedy` 核对材料编号，选择 `accept` 或 `return`。整改后的放行使用相应的新检验和清点。 | `deviation/<编号>`、`deviations` |
| 放行 | 委托方用 `release-lot` 核对 `lot,inspection,inspectionFingerprint,packagingProof`，也可用 `reject-lot` 记录拒绝理由。 | `lot/<编号>`、`lot-history/<编号>?after=…&limit=…` |
| 分拨与收件 | 委托方维护 `add-receiver` 与 `suspend-receiver`；库房用 `dispatch` 指定 `dispatch,docket,receiver,lines`，每行带 `lot,qty,version`。收货方用 `sign-dispatch` 记录 `code,signedAt` 以及每行的 `lot,received,refused`。未签收且无实物处置的发货单可通过 `cancel-dispatch` 撤销。 | `dispatch/<编号>`、`receivers`、`work` |
| 隔离与召回 | 用 `hold-stock` 与 `lift-hold` 管理厂内隔离。委托方用 `raise-recall` 指定 `recall,scope,reason`。范围按 `lot`、`artwork` 或 `source`，用 `ref` 指批号或标签号；以来源召回时另填 `supplier`。厂内以 `confirm-containment` 清点未出货实物，出货件用 `file-recovery` 按发货行、位置和处置凭据记录实物。核对全部数量后用 `close-recall` 结案。 | `recall/<编号>`、`recalls`、`activity?from=…&until=…` |
| 跨县协查 | 销售地属地台用 `open-inquiry` 按门店实际收货凭据（`receipt` 可指向 `dispatch` 签收回执或合成单据）与外箱号 `cartonNo` 开单，候选指针 `candidates` 可只含外箱/标签指认；门店用 `seal-sample` 登记封样，并用 `identify-lot` 后补工厂批号（只写批次认定，不改封样）。生产地县台 `accept-inquiry` 接件，可用 `add-candidate` 加入比对批次、`return-inquiry` 退请补证、`supplement-inquiry` 补送批次、`transfer-inquiry` 转办他县、`attribute-other-plant` 或 `decide-candidate`（`confirmed/excluded/other-plant`）指认实际生产厂；`conclude-inquiry` 出认定、销售地 `close-inquiry` 归档；`sync-receipt` 对账晚到签收短缺。封样用 `transfer-sample`/`receive-sample` 走保管交接，`withdraw-sample` 抽走检样，`record-sample-exam` 登记核验，`replace-sample` 更换损坏封样（旧样全链保留）。留置用 `place-detention`（`scope=carton/candidate`）与 `lift-detention`；排除候选自动解除对应留置。生产资料用 `disclose-material` 按候选范围披露冻结快照（`agreement-version/inspection/packaging-proof/artwork/lot/filing/dispatch/document`），再用 `verify-material` 对具体版本条目确认或退回。 | `inquiry/<编号>`、`inquiries`、`inquiry-history/<编号>?after=&limit=`、`sample/<编号>`、`detention/<编号>` |

消费者可用 `GET /trace/lot/<编号>` 查已放行批次当时的标签信息与召回提示。生产、检验、分拨、申报资料通过各岗位的独立入口办理。分拨活动报表按 UTC 日和传入的左闭右开区间统计，拒收与未收到数量分别计入。召回期间无论新旧放行记录，命中的批次均停止分拨。结案保留该批次的召回提示和已确认的处置历史。

## 跨县协查

销售地收件台（`regulator`，机构号为销售县编号）发现门店标签与台账不一致的来件时，用 `open-inquiry` 开立协查单，指定生产地县 `plantCounty`（必须与销售县不同）、现场门店 `store`（门店 `warehouse` 账号的机构号）、最先登记的外箱号 `cartonNo`、现场货量 `goodsUnits` 和实际收货凭据 `receipt`。凭据可以是合成单据（`kind=document`，带 `document` 编号），也可以关联本服务的发货签收（`kind=dispatch-receipt`，带 `dispatch` 与可选 `lot`）；关联发货单后，晚到的签收短缺可用 `sync-receipt` 按签收实收数对账并保留调整前数量。开单时候选可以为空或只给外箱/标签指针；门店随后用 `identify-lot` 补齐工厂批号，生产地接件后也可用 `add-candidate` 加入比对到的批次。证据同时指向两批货时，协查单最多围绕候选批次组织资料。

**范围最小开放。** 协查单是两县之间的授权通道：两县收件台与门店可见整张单；候选批次涉及的生产厂（`plant`/`lab`/`warehouse`，机构号为厂编号）和委托品牌只得到受限投影——仅见本厂候选对应的资料、留置和本机构保管或交接过的封样。`disclose-material` 必须挂到一个候选，并校验资料属于该候选批次的同一委托/批次闭环；每条披露都把记录当时的完整载荷与指纹冻结在协查单内（`snapshot`、`fingerprint`），因此发起协查时使用的旧委托版本（`agreement-version`，如 `A1.2`）和原检验记录（`inspection`）此后仍可照原样回查，委托修订产生的新版本（如 `A1.4`）是另一条披露条目。

**确认按版本锚定。** `verify-material` 的确认/退回只写在具体资料条目（即具体记录版本）的 `checks` 上；补送新版资料产生新条目，旧条目上的确认不会自动变成对新版的同意，新版必须由生产地核验方另行确认。协查单上的候选决定（`decide-candidate`，含 `confirmed`、`excluded`、`other-plant`）、批次认定（`identifications`）、退补往返（`returnRequests`/`supplements`）、转县（`transfers`）和厂指认（`attributions`）均为追加记录，`GET /desk/inquiry-history/<编号>` 可按机构分页核对全部 `inquiry.*` 事件。

**封样有独立去向。** 封样是独立实体（`inquirySample`），记录封存时的封条号、数量、包装描述和当时可见的批号 `registeredLot`；后续 `identify-lot` 只写协查单的批次认定，不回写任何封样。保管链用 `transfer-sample`（移交登记，带交接凭据与状况）和 `receive-sample`（接收确认）推进，`GET /desk/inquiry/<编号>` 的 `balance.custody` 按保管机构汇总封样剩余数量；`withdraw-sample` 抽走检样并可附核验结论，`record-sample-exam` 单独登记核验；损坏封样用 `replace-sample` 更换，旧样状态置为 `replaced` 但交接、抽样、核验记录全部保留，新样以 `replacement.replaces` 链接旧样。

**数量与留置。** 协查单货量账在查件视图的 `balance` 中给出：`flowableUnits = goodsUnits - sampledUnits - activeDetainedUnits`，即抽走的检样和有效临时留置都从门店当前可流转数量扣除；`sealedHeadUnits`、`custody`、`candidateDetained` 分别说明封样存量、保管分布和各候选留置。`place-detention` 可挂整箱（`scope=carton`）或具体候选（`scope=candidate`，候选已认定批号时带 `lot`，并记录当时命中的独立召回）。`decide-candidate` 作出 `excluded` 时自动解除挂在该候选上的协查留置（`lifted.auto=true`）；人工解除用 `lift-detention`。协查留置与召回是两条处置线：候选排除只解协查留置，命中该批的独立 `recall` 仍按 `confirm-containment`/`file-recovery`/`close-recall` 的原流程保持处置，查件视图的 `balance.recallLots` 会提示仍在生效的独立召回。

**办结。** 生产地县台在核验后用 `conclude-inquiry` 出具 `same-goods`/`different-goods`/`other-producer`/`unresolved` 认定（除 `unresolved` 外须已有候选决定）；销售地县台用 `close-inquiry` 归档，归档后协查单不可再登记新事实。转办后当前承办县变化，原县与被转县都保留查档和时间线核对权限。所有协查资料与人员均使用合成记录；命令同样遵循 `request` 幂等、`version` 乐观锁和毫秒 UTC 时间规则，重发同内容返回原回执，服务重启后数据与回执一致。命令名同时提供少量同义别名（如 `create-inquiry`、`exclude-candidate`、`confirm-material`），查件入口为 `GET /desk/inquiries` 与 `GET /desk/inquiry/<编号>`。

## 验证

`npm test` 使用临时数据库，覆盖双方确认、地方工作日、标签变更、整改后复检、分拨互斥、签收差异和召回恢复，以及跨县协查的两候选范围披露、逐版确认隔离、封样保管链、检样扣量、排除解留置与独立召回并存、转县权限、幂等和重启持久化。`npm run accept` 在构建后走独立 HTTP 实例，执行委托、检验放行、门店签收、召回和服务重开。`npm run accept:inquiry` 另走一遍跨县协查验收脚本（开单、补批号、交接抽检、版本核验、排除留置、归档与重开核对）。测试凭据在进程内临时生成。
