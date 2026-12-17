# 人工协作、项目工具和资产

以 100 个语音切分点为例。Developer 先完成能可靠判断的 96 个，把另外 4 个连同建议位置、判断依据交给你。打开项目里的「待我处理」，默认只显示这 4 个。可靠评分可作为参考，是否需要人工确认由具体任务决定，工作台没有统一的置信度阈值。

## 处理一次请求

1. 从 Ticket 或「待我处理」进入协作。切分位置采用相对原音频起点的整数毫秒。试听前后段，确认建议或调整位置。超过 32 MiB 的素材可用播放器定位，不在浏览器解码整段波形。
2. 想抽查时，切换到「AI 结果」查看随本次请求附带的自动项，选中后加入人工复核。封存后还可从本次素材的固定版本加选已有目标。其他资产仍在项目资产库里。
3. 草稿自动保存，等到「已保存」再离开。需要 AI 重做或遇到异常时填写备注。退回和异常的目标不会作为已确认值写入新版本。
4. AI 可以继续做独立工作并追加事项。等工作集封存、必填项处理完，再点击「提交结果并继续开发」。同轮有多份请求时，全部提交后才恢复原 Ticket。等待期间其他 Ticket 可以运行。
5. 提交时保留无关目标的最新值。若有人已更新同一目标，先同步再重新确认冲突项。等待期间工作区变动会暂停自动恢复。取消任务或退回待授权会关闭未完成的请求。

## 独立使用与引用

在「资产库」新建资产，可以上传素材或从项目文件、固定 Ticket 成果导入。用稳定的业务标识区分目标，例如字幕行 ID。打开工具，处理完选择「保存为资产版本」。语音切分保留原始录音和切分点，实际导出音频可以交给后续 Ticket 执行。

在资产详情选择具体版本，可直接关联 Ticket、创建 Ticket，或复制 `@asset(资产UUID@版本号)` 到新 Ticket 描述。同一 Ticket 对同一资产固定一个版本，后续编辑不会自动改变已有引用。工作台在项目内按 SHA-256 复用相同的素材文件。备份工作台时请同时保留数据库与 `data/studio/`。

## 复用项目工具

内置工具为语音切分和数据审核。临时工具可在协作页点「保存到项目工具库」，写入项目主目录下的 `.workbench/tools/<id>/`。同名目录受保护。需要跨机器共享时，将该目录纳入项目 Git。已发起的协作保留当时的工具快照。

自定义工具由 `tool.json` 和内联脚本、样式的单文件页面组成。示例目录为 `.workbench/tools/line-review/`。

```json
{
  "id": "line-review",
  "name": "台词校对",
  "version": "1.0",
  "description": "逐行校对文字",
  "entry": "index.html"
}
```

```html
<textarea id="line"></textarea>
<script>
  const input = document.getElementById('line');
  window.addEventListener('message', (event) => {
    if (event.source !== parent || event.data?.type !== 'workbench:item') return;
    input.value = String(event.data.item.value ?? '');
  });
  input.oninput = () => parent.postMessage({type: 'workbench:draft', value: input.value}, '*');
</script>
```

页面在沙箱中运行，只接收当前事项。草稿用 JSON 值传回，由人在外层确认。不要依赖外部网络或在页面中放密钥。仅保存和使用可信工具。

## Agent 接入

- 用 `workbench_assets` 和 `workbench_read_asset` 查找已有工具和固定版本。授权开发中的 Ticket 可用 `workbench_save_asset` 登记工作区相对路径或结构化数据。
- 用 `workbench_create_collaboration` 指定工具、资产 ID、版本、目标标识和建议。自动项可存入原资产版本，也可随工作集传入并设置 `automatic: true` 供抽查。不要自动覆盖人工确认值。
- 用 `workbench_append_collaboration` 追加待处理项。清理临时进程后调用 `workbench_wait_collaboration` 并结束本轮，无需轮询。恢复后用 `workbench_get_collaboration_result` 逐页读取决策与版本，再处理剩余工作。
