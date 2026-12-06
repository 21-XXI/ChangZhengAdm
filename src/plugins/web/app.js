/*
 * mini-harness Web 客户端。
 *
 * 界面结构照 DSH 的 AppFrame：左侧栏（导航 + 当前面板的列表）、中栏（对话/任务图/运行/配置）、
 * 右侧栏（贴边详情）。对话是"节点流"：user / assistant-step / tool-call / turn-tail。
 */

const $ = (sel) => document.querySelector(sel);
const DESKTOP = Boolean(window.adm);

/* 像素艺术字：革命尚未成功 / 同志仍需努力（由 desktop/tools 里的脚本生成，点阵矩形 → SVG，缩放不糊） */
const HERO_SVG = `<svg class="hero-svg" viewBox="0 0 116 46" shape-rendering="crispEdges" aria-hidden="true"><g class="hero-line hero-line-1"><rect x="13" y="2" width="1" height="1"/>
<rect x="28" y="2" width="2" height="1"/>
<rect x="66" y="2" width="1" height="1"/>
<rect x="87" y="2" width="1" height="1"/>
<rect x="90" y="2" width="1" height="1"/>
<rect x="6" y="3" width="1" height="1"/>
<rect x="12" y="3" width="2" height="1"/>
<rect x="28" y="3" width="2" height="1"/>
<rect x="47" y="3" width="2" height="1"/>
<rect x="66" y="3" width="2" height="1"/>
<rect x="87" y="3" width="1" height="1"/>
<rect x="90" y="3" width="2" height="1"/>
<rect x="107" y="3" width="1" height="1"/>
<rect x="2" y="4" width="16" height="1"/>
<rect x="27" y="4" width="4" height="1"/>
<rect x="41" y="4" width="2" height="1"/>
<rect x="47" y="4" width="2" height="1"/>
<rect x="53" y="4" width="2" height="1"/>
<rect x="66" y="4" width="2" height="1"/>
<rect x="87" y="4" width="1" height="1"/>
<rect x="91" y="4" width="2" height="1"/>
<rect x="107" y="4" width="1" height="1"/>
<rect x="6" y="5" width="2" height="1"/>
<rect x="12" y="5" width="2" height="1"/>
<rect x="26" y="5" width="2" height="1"/>
<rect x="30" y="5" width="2" height="1"/>
<rect x="42" y="5" width="2" height="1"/>
<rect x="47" y="5" width="2" height="1"/>
<rect x="52" y="5" width="2" height="1"/>
<rect x="60" y="5" width="13" height="1"/>
<rect x="87" y="5" width="2" height="1"/>
<rect x="91" y="5" width="1" height="1"/>
<rect x="97" y="5" width="7" height="1"/>
<rect x="107" y="5" width="1" height="1"/>
<rect x="6" y="6" width="2" height="1"/>
<rect x="12" y="6" width="2" height="1"/>
<rect x="25" y="6" width="2" height="1"/>
<rect x="31" y="6" width="2" height="1"/>
<rect x="43" y="6" width="2" height="1"/>
<rect x="47" y="6" width="2" height="1"/>
<rect x="51" y="6" width="2" height="1"/>
<rect x="61" y="6" width="12" height="1"/>
<rect x="79" y="6" width="15" height="1"/>
<rect x="100" y="6" width="1" height="1"/>
<rect x="104" y="6" width="1" height="1"/>
<rect x="106" y="6" width="2" height="1"/>
<rect x="6" y="7" width="8" height="1"/>
<rect x="23" y="7" width="4" height="1"/>
<rect x="31" y="7" width="5" height="1"/>
<rect x="47" y="7" width="2" height="1"/>
<rect x="51" y="7" width="1" height="1"/>
<rect x="66" y="7" width="2" height="1"/>
<rect x="79" y="7" width="2" height="1"/>
<rect x="87" y="7" width="1" height="1"/>
<rect x="100" y="7" width="1" height="1"/>
<rect x="104" y="7" width="9" height="1"/>
<rect x="9" y="8" width="2" height="1"/>
<rect x="21" y="8" width="3" height="1"/>
<rect x="26" y="8" width="6" height="1"/>
<rect x="34" y="8" width="3" height="1"/>
<rect x="41" y="8" width="14" height="1"/>
<rect x="66" y="8" width="2" height="1"/>
<rect x="79" y="8" width="2" height="1"/>
<rect x="87" y="8" width="2" height="1"/>
<rect x="91" y="8" width="1" height="1"/>
<rect x="100" y="8" width="1" height="1"/>
<rect x="107" y="8" width="1" height="1"/>
<rect x="111" y="8" width="2" height="1"/>
<rect x="4" y="9" width="12" height="1"/>
<rect x="41" y="9" width="1" height="1"/>
<rect x="54" y="9" width="1" height="1"/>
<rect x="59" y="9" width="15" height="1"/>
<rect x="79" y="9" width="6" height="1"/>
<rect x="87" y="9" width="2" height="1"/>
<rect x="91" y="9" width="2" height="1"/>
<rect x="100" y="9" width="1" height="1"/>
<rect x="106" y="9" width="2" height="1"/>
<rect x="111" y="9" width="1" height="1"/>
<rect x="4" y="10" width="2" height="1"/>
<rect x="9" y="10" width="2" height="1"/>
<rect x="15" y="10" width="1" height="1"/>
<rect x="23" y="10" width="5" height="1"/>
<rect x="30" y="10" width="5" height="1"/>
<rect x="41" y="10" width="1" height="1"/>
<rect x="54" y="10" width="1" height="1"/>
<rect x="64" y="10" width="5" height="1"/>
<rect x="73" y="10" width="1" height="1"/>
<rect x="79" y="10" width="6" height="1"/>
<rect x="87" y="10" width="2" height="1"/>
<rect x="90" y="10" width="2" height="1"/>
<rect x="100" y="10" width="1" height="1"/>
<rect x="106" y="10" width="2" height="1"/>
<rect x="111" y="10" width="1" height="1"/>
<rect x="4" y="11" width="1" height="1"/>
<rect x="9" y="11" width="2" height="1"/>
<rect x="15" y="11" width="1" height="1"/>
<rect x="23" y="11" width="2" height="1"/>
<rect x="27" y="11" width="1" height="1"/>
<rect x="30" y="11" width="1" height="1"/>
<rect x="34" y="11" width="1" height="1"/>
<rect x="41" y="11" width="1" height="1"/>
<rect x="44" y="11" width="7" height="1"/>
<rect x="54" y="11" width="1" height="1"/>
<rect x="64" y="11" width="5" height="1"/>
<rect x="79" y="11" width="2" height="1"/>
<rect x="84" y="11" width="1" height="1"/>
<rect x="87" y="11" width="2" height="1"/>
<rect x="90" y="11" width="2" height="1"/>
<rect x="100" y="11" width="1" height="1"/>
<rect x="106" y="11" width="2" height="1"/>
<rect x="111" y="11" width="1" height="1"/>
<rect x="4" y="12" width="12" height="1"/>
<rect x="23" y="12" width="2" height="1"/>
<rect x="27" y="12" width="1" height="1"/>
<rect x="30" y="12" width="1" height="1"/>
<rect x="34" y="12" width="1" height="1"/>
<rect x="41" y="12" width="1" height="1"/>
<rect x="44" y="12" width="2" height="1"/>
<rect x="50" y="12" width="1" height="1"/>
<rect x="54" y="12" width="1" height="1"/>
<rect x="63" y="12" width="2" height="1"/>
<rect x="66" y="12" width="4" height="1"/>
<rect x="79" y="12" width="2" height="1"/>
<rect x="84" y="12" width="1" height="1"/>
<rect x="88" y="12" width="3" height="1"/>
<rect x="100" y="12" width="1" height="1"/>
<rect x="106" y="12" width="1" height="1"/>
<rect x="111" y="12" width="1" height="1"/>
<rect x="9" y="13" width="2" height="1"/>
<rect x="23" y="13" width="2" height="1"/>
<rect x="27" y="13" width="1" height="1"/>
<rect x="30" y="13" width="1" height="1"/>
<rect x="34" y="13" width="1" height="1"/>
<rect x="41" y="13" width="1" height="1"/>
<rect x="44" y="13" width="2" height="1"/>
<rect x="50" y="13" width="1" height="1"/>
<rect x="54" y="13" width="1" height="1"/>
<rect x="62" y="13" width="2" height="1"/>
<rect x="66" y="13" width="2" height="1"/>
<rect x="69" y="13" width="2" height="1"/>
<rect x="79" y="13" width="2" height="1"/>
<rect x="84" y="13" width="1" height="1"/>
<rect x="88" y="13" width="2" height="1"/>
<rect x="100" y="13" width="4" height="1"/>
<rect x="106" y="13" width="1" height="1"/>
<rect x="111" y="13" width="1" height="1"/>
<rect x="9" y="14" width="2" height="1"/>
<rect x="17" y="14" width="1" height="1"/>
<rect x="23" y="14" width="5" height="1"/>
<rect x="30" y="14" width="1" height="1"/>
<rect x="34" y="14" width="1" height="1"/>
<rect x="41" y="14" width="1" height="1"/>
<rect x="44" y="14" width="7" height="1"/>
<rect x="54" y="14" width="1" height="1"/>
<rect x="61" y="14" width="3" height="1"/>
<rect x="66" y="14" width="2" height="1"/>
<rect x="70" y="14" width="2" height="1"/>
<rect x="79" y="14" width="2" height="1"/>
<rect x="84" y="14" width="1" height="1"/>
<rect x="88" y="14" width="2" height="1"/>
<rect x="97" y="14" width="6" height="1"/>
<rect x="105" y="14" width="2" height="1"/>
<rect x="111" y="14" width="1" height="1"/>
<rect x="2" y="15" width="16" height="1"/>
<rect x="23" y="15" width="2" height="1"/>
<rect x="27" y="15" width="1" height="1"/>
<rect x="30" y="15" width="1" height="1"/>
<rect x="32" y="15" width="3" height="1"/>
<rect x="41" y="15" width="1" height="1"/>
<rect x="45" y="15" width="6" height="1"/>
<rect x="54" y="15" width="1" height="1"/>
<rect x="60" y="15" width="2" height="1"/>
<rect x="66" y="15" width="2" height="1"/>
<rect x="71" y="15" width="4" height="1"/>
<rect x="79" y="15" width="1" height="1"/>
<rect x="82" y="15" width="3" height="1"/>
<rect x="87" y="15" width="4" height="1"/>
<rect x="93" y="15" width="1" height="1"/>
<rect x="97" y="15" width="2" height="1"/>
<rect x="104" y="15" width="2" height="1"/>
<rect x="111" y="15" width="1" height="1"/>
<rect x="9" y="16" width="2" height="1"/>
<rect x="23" y="16" width="1" height="1"/>
<rect x="30" y="16" width="1" height="1"/>
<rect x="41" y="16" width="1" height="1"/>
<rect x="54" y="16" width="1" height="1"/>
<rect x="59" y="16" width="2" height="1"/>
<rect x="66" y="16" width="2" height="1"/>
<rect x="72" y="16" width="3" height="1"/>
<rect x="78" y="16" width="2" height="1"/>
<rect x="82" y="16" width="2" height="1"/>
<rect x="86" y="16" width="2" height="1"/>
<rect x="90" y="16" width="4" height="1"/>
<rect x="103" y="16" width="2" height="1"/>
<rect x="110" y="16" width="2" height="1"/>
<rect x="9" y="17" width="2" height="1"/>
<rect x="30" y="17" width="1" height="1"/>
<rect x="41" y="17" width="1" height="1"/>
<rect x="52" y="17" width="3" height="1"/>
<rect x="66" y="17" width="2" height="1"/>
<rect x="78" y="17" width="2" height="1"/>
<rect x="84" y="17" width="3" height="1"/>
<rect x="90" y="17" width="4" height="1"/>
<rect x="102" y="17" width="3" height="1"/>
<rect x="108" y="17" width="3" height="1"/>
<rect x="9" y="18" width="2" height="1"/>
<rect x="30" y="18" width="1" height="1"/>
<rect x="52" y="18" width="1" height="1"/>
<rect x="66" y="18" width="1" height="1"/>
<rect x="84" y="18" width="1" height="1"/>
<rect x="92" y="18" width="1" height="1"/>
<rect x="103" y="18" width="1" height="1"/></g><g class="hero-line hero-line-2"><rect x="28" y="24" width="2" height="1"/>
<rect x="82" y="24" width="1" height="1"/>
<rect x="104" y="24" width="1" height="1"/>
<rect x="3" y="25" width="14" height="1"/>
<rect x="28" y="25" width="2" height="1"/>
<rect x="44" y="25" width="1" height="1"/>
<rect x="46" y="25" width="8" height="1"/>
<rect x="61" y="25" width="13" height="1"/>
<rect x="81" y="25" width="2" height="1"/>
<rect x="104" y="25" width="1" height="1"/>
<rect x="3" y="26" width="14" height="1"/>
<rect x="28" y="26" width="2" height="1"/>
<rect x="43" y="26" width="2" height="1"/>
<rect x="46" y="26" width="8" height="1"/>
<rect x="66" y="26" width="2" height="1"/>
<rect x="79" y="26" width="14" height="1"/>
<rect x="104" y="26" width="1" height="1"/>
<rect x="3" y="27" width="1" height="1"/>
<rect x="16" y="27" width="1" height="1"/>
<rect x="21" y="27" width="16" height="1"/>
<rect x="43" y="27" width="1" height="1"/>
<rect x="48" y="27" width="1" height="1"/>
<rect x="53" y="27" width="1" height="1"/>
<rect x="59" y="27" width="16" height="1"/>
<rect x="79" y="27" width="7" height="1"/>
<rect x="87" y="27" width="2" height="1"/>
<rect x="91" y="27" width="2" height="1"/>
<rect x="104" y="27" width="1" height="1"/>
<rect x="3" y="28" width="1" height="1"/>
<rect x="6" y="28" width="8" height="1"/>
<rect x="16" y="28" width="1" height="1"/>
<rect x="28" y="28" width="2" height="1"/>
<rect x="42" y="28" width="2" height="1"/>
<rect x="48" y="28" width="1" height="1"/>
<rect x="52" y="28" width="2" height="1"/>
<rect x="59" y="28" width="2" height="1"/>
<rect x="66" y="28" width="2" height="1"/>
<rect x="73" y="28" width="2" height="1"/>
<rect x="80" y="28" width="2" height="1"/>
<rect x="84" y="28" width="2" height="1"/>
<rect x="88" y="28" width="1" height="1"/>
<rect x="91" y="28" width="1" height="1"/>
<rect x="98" y="28" width="14" height="1"/>
<rect x="3" y="29" width="1" height="1"/>
<rect x="6" y="29" width="9" height="1"/>
<rect x="16" y="29" width="1" height="1"/>
<rect x="28" y="29" width="2" height="1"/>
<rect x="42" y="29" width="2" height="1"/>
<rect x="48" y="29" width="1" height="1"/>
<rect x="52" y="29" width="2" height="1"/>
<rect x="59" y="29" width="2" height="1"/>
<rect x="62" y="29" width="3" height="1"/>
<rect x="66" y="29" width="2" height="1"/>
<rect x="69" y="29" width="3" height="1"/>
<rect x="73" y="29" width="2" height="1"/>
<rect x="80" y="29" width="2" height="1"/>
<rect x="84" y="29" width="1" height="1"/>
<rect x="88" y="29" width="4" height="1"/>
<rect x="98" y="29" width="14" height="1"/>
<rect x="3" y="30" width="1" height="1"/>
<rect x="16" y="30" width="1" height="1"/>
<rect x="28" y="30" width="2" height="1"/>
<rect x="41" y="30" width="3" height="1"/>
<rect x="48" y="30" width="1" height="1"/>
<rect x="52" y="30" width="2" height="1"/>
<rect x="66" y="30" width="2" height="1"/>
<rect x="81" y="30" width="4" height="1"/>
<rect x="89" y="30" width="2" height="1"/>
<rect x="104" y="30" width="1" height="1"/>
<rect x="111" y="30" width="1" height="1"/>
<rect x="3" y="31" width="1" height="1"/>
<rect x="16" y="31" width="1" height="1"/>
<rect x="23" y="31" width="12" height="1"/>
<rect x="41" y="31" width="3" height="1"/>
<rect x="48" y="31" width="1" height="1"/>
<rect x="52" y="31" width="4" height="1"/>
<rect x="62" y="31" width="3" height="1"/>
<rect x="66" y="31" width="2" height="1"/>
<rect x="69" y="31" width="3" height="1"/>
<rect x="82" y="31" width="4" height="1"/>
<rect x="88" y="31" width="4" height="1"/>
<rect x="103" y="31" width="2" height="1"/>
<rect x="111" y="31" width="1" height="1"/>
<rect x="3" y="32" width="1" height="1"/>
<rect x="7" y="32" width="6" height="1"/>
<rect x="16" y="32" width="1" height="1"/>
<rect x="23" y="32" width="1" height="1"/>
<rect x="34" y="32" width="1" height="1"/>
<rect x="40" y="32" width="4" height="1"/>
<rect x="48" y="32" width="1" height="1"/>
<rect x="54" y="32" width="2" height="1"/>
<rect x="80" y="32" width="3" height="1"/>
<rect x="85" y="32" width="4" height="1"/>
<rect x="91" y="32" width="3" height="1"/>
<rect x="103" y="32" width="2" height="1"/>
<rect x="110" y="32" width="2" height="1"/>
<rect x="3" y="33" width="1" height="1"/>
<rect x="7" y="33" width="1" height="1"/>
<rect x="12" y="33" width="1" height="1"/>
<rect x="16" y="33" width="1" height="1"/>
<rect x="42" y="33" width="2" height="1"/>
<rect x="47" y="33" width="2" height="1"/>
<rect x="54" y="33" width="2" height="1"/>
<rect x="59" y="33" width="16" height="1"/>
<rect x="79" y="33" width="2" height="1"/>
<rect x="84" y="33" width="2" height="1"/>
<rect x="103" y="33" width="2" height="1"/>
<rect x="110" y="33" width="2" height="1"/>
<rect x="3" y="34" width="1" height="1"/>
<rect x="7" y="34" width="1" height="1"/>
<rect x="12" y="34" width="1" height="1"/>
<rect x="16" y="34" width="1" height="1"/>
<rect x="28" y="34" width="2" height="1"/>
<rect x="42" y="34" width="2" height="1"/>
<rect x="47" y="34" width="2" height="1"/>
<rect x="54" y="34" width="2" height="1"/>
<rect x="66" y="34" width="2" height="1"/>
<rect x="79" y="34" width="13" height="1"/>
<rect x="103" y="34" width="1" height="1"/>
<rect x="110" y="34" width="2" height="1"/>
<rect x="3" y="35" width="1" height="1"/>
<rect x="7" y="35" width="1" height="1"/>
<rect x="12" y="35" width="1" height="1"/>
<rect x="16" y="35" width="1" height="1"/>
<rect x="23" y="35" width="1" height="1"/>
<rect x="25" y="35" width="2" height="1"/>
<rect x="29" y="35" width="2" height="1"/>
<rect x="34" y="35" width="1" height="1"/>
<rect x="42" y="35" width="2" height="1"/>
<rect x="47" y="35" width="1" height="1"/>
<rect x="54" y="35" width="2" height="1"/>
<rect x="61" y="35" width="13" height="1"/>
<rect x="80" y="35" width="12" height="1"/>
<rect x="102" y="35" width="2" height="1"/>
<rect x="110" y="35" width="2" height="1"/>
<rect x="3" y="36" width="1" height="1"/>
<rect x="7" y="36" width="6" height="1"/>
<rect x="16" y="36" width="1" height="1"/>
<rect x="22" y="36" width="2" height="1"/>
<rect x="25" y="36" width="2" height="1"/>
<rect x="29" y="36" width="2" height="1"/>
<rect x="34" y="36" width="2" height="1"/>
<rect x="42" y="36" width="2" height="1"/>
<rect x="46" y="36" width="2" height="1"/>
<rect x="54" y="36" width="1" height="1"/>
<rect x="60" y="36" width="14" height="1"/>
<rect x="84" y="36" width="1" height="1"/>
<rect x="90" y="36" width="2" height="1"/>
<rect x="101" y="36" width="2" height="1"/>
<rect x="110" y="36" width="2" height="1"/>
<rect x="3" y="37" width="1" height="1"/>
<rect x="16" y="37" width="1" height="1"/>
<rect x="22" y="37" width="1" height="1"/>
<rect x="25" y="37" width="2" height="1"/>
<rect x="32" y="37" width="1" height="1"/>
<rect x="35" y="37" width="2" height="1"/>
<rect x="42" y="37" width="2" height="1"/>
<rect x="46" y="37" width="2" height="1"/>
<rect x="54" y="37" width="1" height="1"/>
<rect x="60" y="37" width="2" height="1"/>
<rect x="64" y="37" width="2" height="1"/>
<rect x="68" y="37" width="2" height="1"/>
<rect x="72" y="37" width="2" height="1"/>
<rect x="83" y="37" width="2" height="1"/>
<rect x="90" y="37" width="2" height="1"/>
<rect x="100" y="37" width="3" height="1"/>
<rect x="110" y="37" width="2" height="1"/>
<rect x="3" y="38" width="1" height="1"/>
<rect x="16" y="38" width="1" height="1"/>
<rect x="21" y="38" width="2" height="1"/>
<rect x="25" y="38" width="2" height="1"/>
<rect x="32" y="38" width="2" height="1"/>
<rect x="42" y="38" width="2" height="1"/>
<rect x="45" y="38" width="2" height="1"/>
<rect x="53" y="38" width="2" height="1"/>
<rect x="60" y="38" width="2" height="1"/>
<rect x="64" y="38" width="2" height="1"/>
<rect x="68" y="38" width="2" height="1"/>
<rect x="72" y="38" width="2" height="1"/>
<rect x="81" y="38" width="3" height="1"/>
<rect x="90" y="38" width="2" height="1"/>
<rect x="99" y="38" width="3" height="1"/>
<rect x="109" y="38" width="3" height="1"/>
<rect x="3" y="39" width="1" height="1"/>
<rect x="14" y="39" width="3" height="1"/>
<rect x="25" y="39" width="8" height="1"/>
<rect x="42" y="39" width="2" height="1"/>
<rect x="45" y="39" width="1" height="1"/>
<rect x="51" y="39" width="4" height="1"/>
<rect x="60" y="39" width="2" height="1"/>
<rect x="64" y="39" width="2" height="1"/>
<rect x="68" y="39" width="2" height="1"/>
<rect x="71" y="39" width="3" height="1"/>
<rect x="79" y="39" width="3" height="1"/>
<rect x="87" y="39" width="4" height="1"/>
<rect x="98" y="39" width="3" height="1"/>
<rect x="107" y="39" width="4" height="1"/>
<rect x="3" y="40" width="1" height="1"/>
<rect x="14" y="40" width="2" height="1"/>
<rect x="42" y="40" width="2" height="1"/>
<rect x="52" y="40" width="1" height="1"/>
<rect x="61" y="40" width="1" height="1"/>
<rect x="71" y="40" width="2" height="1"/>
<rect x="79" y="40" width="1" height="1"/>
<rect x="88" y="40" width="2" height="1"/>
<rect x="98" y="40" width="1" height="1"/></g></svg>`;
const state = {
  view: 'chat',
  advancedInfo: localStorage.getItem('harness.advanced') === '1',
  collapsed: false,
  sessions: [],
  sessionId: null,
  sessionQuery: '',
  sessionLimit: 30,
  pinnedSessions: [],
  sessionRenames: {},
  /** 工作模式清单（/api/modes）与当前工作区记录（/api/workspace） */
  modes: [],
  defaultMode: 'standard',
  newMode: 'standard',
  models: [],
  defaultModel: '',
  mcpTools: [],
  mcpSuggestions: [],
  workspace: null,
  // 对话是一条**节点流**：消息与工具卡按发生顺序排在同一个数组里。
  // 不再用 messages + tools Map 两套结构 —— 那样工具卡只能排在所有消息之后，时间线是错的。
  chat: { nodes: [], live: '', reasoning: '', approvals: [], questions: [], running: false, es: null, mode: 'standard', model: '', permission: 'workspace-write', reasoningEffort: undefined, task: null },
  palette: null,
  providers: null,
  providerKeySet: {},
  providersDefault: null,
  providersLoading: false,
  externalConsole: { available: null, runId: null, text: '', status: 'idle', error: '', es: null, history: null, interactive: false },
  pty: { available: null, runId: null, text: '', raw: '', status: 'idle', error: '', es: null, runs: null, term: null, fit: null },
  cards: null,
  cardsLoading: false,
  cardReveal: null,
  heroClicks: 0,
  plugins: [],
  commands: [],
  pluginRoot: '',
  pluginsRestartRequired: false,
  agents: {},
  agentsPath: '',
  agentMode: 'standard',
  agentTab: 'config',
  agentBackends: [],
  catalog: [],
  env: null,
  graphs: [],
  graph: null,
  graphPath: '',
  /** 任务图画布：选中的角色、连线起点 */
  graphNodeId: null,
  graphLinkFrom: null,
  runs: [],
  runId: null,
  run: null,
  runStream: null,
  runStreamId: null,
  runClosedId: null,
  menu: null,
  menuPanel: null,
  desktopConfig: null,
  settingsError: null,
  settingsLoading: false,
  /** 记忆库（只读）：/api/memory/episodes 的快照 */
  memory: null,
  memoryError: null,
  memoryLoading: false,
  /** 归档学习设置（模型 token 是否已批准） */
  memorySettings: null,
  /** 审批白名单（服务端持久化） */
  approvalRules: [],
  /** 文件快照（写前回滚点） */
  snapshots: null,
  snapshotsLoading: false,
  snapshotDetail: null,
};

/* ---------------------------------- 工具 ---------------------------------- */

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
    else node.setAttribute(key, value);
  }
  for (const child of children.flat()) if (child !== null && child !== undefined && child !== '') node.append(child);
  return node;
}

function toast(message, isError) {
  const node = $('#toast');
  node.textContent = message;
  node.className = 'toast show' + (isError ? ' err' : '');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { node.className = 'toast'; }, 3600);
}

const AUTH_TOKEN = window.__HARNESS_TOKEN__ || '';
const I18N = window.MHI18N;
const t = (key, fallback) => (I18N ? I18N.translate(I18N.lang(), key, fallback) : (fallback === undefined ? key : fallback));
if (I18N && I18N.lang() === 'en') document.documentElement.lang = 'en';
const withToken = (path) => (AUTH_TOKEN ? `${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(AUTH_TOKEN)}` : path);

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(AUTH_TOKEN ? { 'x-harness-token': AUTH_TOKEN } : {}),
      ...(options.headers || {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `${response.status} ${response.statusText}`);
  return data;
}

const renderMode = () => localStorage.getItem('renderMode') || 'markdown';
const md = (node, text) => { node.innerHTML = window.MHRenderers.get(renderMode())(text || ''); return node; };
const fmt = (n) => (n >= 10000 ? `${Math.round(n / 1000)}k` : String(n ?? 0));
const adv = (node) => (state.advancedInfo ? node : null);
function setAdvancedInfo(value) {
  state.advancedInfo = Boolean(value);
  localStorage.setItem('harness.advanced', state.advancedInfo ? '1' : '0');
  renderMain();
}

/* -------------------------------- 工作模式 -------------------------------- */

function modeOf(id) {
  return state.modes.find((mode) => mode.id === id) || state.modes.find((mode) => mode.id === 'standard') || null;
}
const modeLabelOf = (id) => (modeOf(id) || {}).label || '标准模式';
const modeBadgeOf = (id) => (modeOf(id) || {}).badge || '标准';
function sessionMode() {
  const session = state.sessions.find((item) => item.id === state.sessionId);
  return state.chat.mode || session?.mode || state.defaultMode || 'standard';
}
function sessionModel() {
  const session = state.sessions.find((item) => item.id === state.sessionId);
  return state.chat.model || session?.model || state.defaultModel || '';
}
function longTaskStarted() {
  if (state.chat.task) return true;
  return (state.runs || []).some((run) => run.mode === 'long-horizon' || run.kind === 'long-horizon');
}

/* ---------------------------------- 路由 ---------------------------------- */

const VIEW_PATH = { chat: '/', graph: '/graph', runs: '/runs', editor: '/editor', settings: '/settings', plugins: '/plugins', memory: '/memory', cards: '/cards', terminal: '/terminal' };
const VIEW_TITLE = {
  chat: t('nav.chat', '对话'),
  graph: t('nav.graph', '任务图'),
  runs: t('nav.runs', '任务'),
  editor: t('nav.editor', 'Agent'),
  settings: t('nav.settings', '设置'),
  plugins: t('nav.plugins', '插件'),
  memory: t('nav.memory', '记忆'),
  cards: '卡册',
  terminal: '终端',
};

function viewFromPath() {
  const path = location.pathname.replace(/\/+$/, '') || '/';
  if (path === '/graph' || path === '/graph.html') return 'graph';
  if (path === '/runs' || path === '/runs.html') return 'runs';
  if (path === '/editor') return 'editor';
  if (path === '/settings') return 'settings';
  if (path === '/plugins') return 'plugins';
  if (path === '/memory') return 'memory';
  if (path === '/cards') return 'cards';
  if (path === '/terminal') return 'terminal';
  return 'chat';
}

function go(view) {
  state.view = view;
  history.pushState({}, '', VIEW_PATH[view] ?? '/');
  render();
  if (view === 'plugins') void loadPlugins();
  if (view === 'memory') void loadMemory();
  if (view === 'cards') void loadCards();
}

window.addEventListener('popstate', () => { state.view = viewFromPath(); render(); });

/* ---------------------------------- 侧栏 ---------------------------------- */

function renderSidebar() {
  const box = $('#sidebar');
  box.textContent = '';

  // 桌面端：品牌在侧栏顶部（DSH 的 deepseek HARNESS 位置），点击 = 新对话
  if (DESKTOP) {
    const wordmark = window.adm && window.adm.assetUrl ? window.adm.assetUrl('wordmark.png') : '';
    box.append(el('button', {
      class: 'side-brand',
      type: 'button',
      title: '新建会话',
      onclick: () => newSession(),
    },
      wordmark
        ? el('img', { class: 'side-wordmark', src: wordmark, alt: 'ChangZheng ADM', draggable: 'false' })
        : el('div', { class: 'brand' }, 'ChangZheng ADM')));
  } else {
    box.append(
      el('div', { class: 'sidebar-head' },
        el('div', { class: 'brand' }, 'mini-harness', el('small', {}, 'M26')),
        el('button', { class: 'icon-btn', title: '新建会话', onclick: () => newSession() }, '+')),
    );
  }

  // 新会话：模式/模型/工作区都在输入框下面切换（DSH 的位置），侧栏只留入口
  if (state.view === 'chat') {
    box.append(el('div', { class: 'new-session-row' },
      el('button', { class: 'new-session', onclick: () => newSession() }, '＋ 新会话')));
  }

  const nav = el('div', { class: 'nav' });
  const counts = { chat: state.sessions.length, runs: state.runs.length, memory: state.memory?.summary?.total ?? 0, cards: state.cards?.cards?.length ?? 0 };
  const glyphs = { chat: '◍', runs: '▤', graph: '◇', editor: '⌘', memory: '◈', cards: '▣', terminal: '▤', plugins: '▦', settings: '⚙' };
  const navItem = (view) => el('div', {
    class: 'nav-item',
    'data-active': view === state.view ? '1' : '0',
    onclick: () => go(view),
  },
    el('span', { class: 'glyph' }, glyphs[view]),
    el('span', {}, VIEW_TITLE[view]),
    el('span', { class: 'count' }, counts[view] ? String(counts[view]) : ''));

  nav.append(el('div', { class: 'nav-group' },
    el('div', { class: 'nav-label' }, '工作'),
    ...['chat', ...(longTaskStarted() ? ['runs'] : []), 'memory', ...(state.pty.available ? ['terminal'] : []), 'plugins'].map(navItem)));
  if (longTaskStarted()) {
    nav.append(el('div', { class: 'nav-group' },
      el('div', { class: 'nav-label' }, '编排'),
      ...['graph'].map(navItem)));
  }
  box.append(nav);

  box.append(el('div', { class: 'sidebar-section' }, el('span', { class: 'label' }, listLabel())));
  if (state.view === 'chat') {
    const search = el('input', {
      class: 'session-search',
      placeholder: '搜索会话…',
      value: state.sessionQuery,
      oninput: (event) => { state.sessionQuery = event.target.value; renderList(box.querySelector('.sidebar-list')); },
    });
    box.append(search);
  }
  const list = el('div', { class: 'sidebar-list' });
  renderList(list);
  box.append(list);

  if (state.advancedInfo) {
    box.append(
      el('div', { class: 'sidebar-foot' },
        el('div', { class: 'env-chip' },
          state.workspace
            ? `${state.workspace.title} · ${state.env ? state.env.env.shell.kind : '…'}`
            : (state.env ? `${state.env.env.shell.kind} · ${state.env.env.packageManager ?? '无包管理器'}` : '探测中…'))),
    );
  }
}

function listLabel() {
  return { chat: '会话', graph: '任务图', runs: '运行记录', editor: 'Agent', settings: '设置', plugins: '插件', memory: '记忆', cards: '卡册', terminal: '终端' }[state.view] || '';
}

function sessionLabel(session) {
  return state.sessionRenames[session.id]
    || (session.title && session.title !== session.id ? session.title : '新会话');
}

async function saveSessionPrefs() {
  try {
    await api('/api/session-prefs', {
      method: 'PUT',
      body: { pinned: state.pinnedSessions, renames: state.sessionRenames },
    });
  } catch { /* 保留本地副本 */ }
}

function togglePinSession(id) {
  const set = new Set(state.pinnedSessions);
  if (set.has(id)) set.delete(id); else set.add(id);
  state.pinnedSessions = [...set];
  localStorage.setItem('mh.pinnedSessions', JSON.stringify(state.pinnedSessions));
  void saveSessionPrefs();
  render();
}

function renameSession(id) {
  const current = state.sessionRenames[id] || '';
  const next = typeof window.prompt === 'function' ? window.prompt('会话名称', current) : null;
  if (next === null) return;
  if (next.trim()) state.sessionRenames[id] = next.trim();
  else delete state.sessionRenames[id];
  localStorage.setItem('mh.sessionRenames', JSON.stringify(state.sessionRenames));
  void saveSessionPrefs();
  render();
}

async function deleteSession(id) {
  if (typeof window.confirm === 'function' && !window.confirm('删除这个会话？')) return;
  try {
    await api(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    state.sessions = state.sessions.filter((session) => session.id !== id);
    if (state.sessionId === id) state.sessionId = null;
    state.pinnedSessions = state.pinnedSessions.filter((pinned) => pinned !== id);
    delete state.sessionRenames[id];
    void saveSessionPrefs();
    render();
    toast('会话已删除');
  } catch (error) {
    toast(error && error.message ? error.message : String(error), true);
  }
}

function renderList(box) {
  const rows = [];
  if (state.view === 'chat') {
    const query = state.sessionQuery.trim().toLowerCase();
    const pinned = new Set(state.pinnedSessions);
    const sessions = state.sessions
      .filter((session) => !query || `${sessionLabel(session)} ${session.id}`.toLowerCase().includes(query))
      .sort((a, b) => (pinned.has(b.id) ? 1 : 0) - (pinned.has(a.id) ? 1 : 0));
    const visible = sessions.slice(0, state.sessionLimit);
    for (const session of visible) {
      const label = sessionLabel(session);
      rows.push(el('div', {
        class: 'row-item row-session', 'data-active': session.id === state.sessionId ? '1' : '0',
        onclick: () => openSession(session.id),
      }, el('div', { class: 't' }, label),
        el('div', { class: 's' }, `${modeBadgeOf(session.mode)}${state.advancedInfo ? ` · ${session.id.slice(0, 14)}` : ''}`),
        el('div', { class: 'row-actions' },
          el('button', { class: 'mini-btn', title: pinned.has(session.id) ? '取消置顶' : '置顶', onclick: (event) => { event.stopPropagation(); togglePinSession(session.id); } }, pinned.has(session.id) ? '★' : '☆'),
          el('button', { class: 'mini-btn', title: '重命名', onclick: (event) => { event.stopPropagation(); renameSession(session.id); } }, '✎'),
          el('button', { class: 'mini-btn', title: '删除', onclick: (event) => { event.stopPropagation(); deleteSession(session.id); } }, '×'))));
    }
    if (rows.length === 0) rows.push(el('div', { class: 'empty' }, query ? '没有匹配的会话' : '还没有会话'));
    if (sessions.length > visible.length) {
      rows.push(el('button', { class: 'ghost-btn session-more', onclick: () => { state.sessionLimit += 30; render(); } }, `加载更多（还有 ${sessions.length - visible.length}）`));
    }
  } else if (state.view === 'graph') {
    for (const graph of state.graphs) {
      rows.push(el('div', {
        class: 'row-item', 'data-active': graph.path === state.graphPath ? '1' : '0',
        onclick: () => loadGraph(graph.path),
      }, el('div', { class: 't' }, graph.id), el('div', { class: 's' }, `${graph.nodes} 节点 · ${graph.brief || graph.path}`)));
    }
    if (rows.length === 0) rows.push(el('div', { class: 'empty' }, '右侧写目标，点「生成」'));
  } else if (state.view === 'runs') {
    for (const run of state.runs) {
      rows.push(el('div', {
        class: 'row-item', 'data-active': run.id === state.runId ? '1' : '0',
        onclick: () => selectRun(run.id),
      }, el('div', { class: 't' }, `${run.kind === 'baseline' ? '基线 · ' : ''}${run.brief || run.graphId}`),
        el('div', { class: 's' }, `${run.status} · in ${fmt(run.ledger.inputTokens)} / out ${fmt(run.ledger.outputTokens)}`)));
    }
    if (rows.length === 0) rows.push(el('div', { class: 'empty' }, '去任务图点「运行」'));
  } else if (state.view === 'editor') {
    // Agent 页左栏就是模式清单：每个模式一份 agent 配置
    for (const [mode, agent] of Object.entries(state.agents || {})) {
      rows.push(el('div', {
        class: 'row-item', 'data-active': mode === state.agentMode ? '1' : '0',
        onclick: () => { state.agentMode = mode; render(); },
      }, el('div', { class: 't' }, modeLabelOf(mode)),
        el('div', { class: 's' }, `${agent?.backend || 'llm'} · ${agent?.model?.model || '—'}`)));
    }
  } else if (state.view === 'settings') {
    // 设置页的分节锚点：像 DSH 一样把设置当成有目录的页面，而不是一张长表单
    for (const [id, label, hint] of [
      ['settings-ui', '界面', '渲染 / 高级信息'],
      ['settings-general', '通用', '工作区 / 端口 / Node'],
      ['settings-model', '模型', 'API Key / Base URL'],
      ['settings-update', '更新', '版本与更新源'],
      ['settings-about', '关于', '版本与日志'],
    ]) {
      rows.push(el('div', {
        class: 'row-item',
        onclick: () => {
          const target = document.getElementById(id);
          if (target && target.scrollIntoView) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        },
      }, el('div', { class: 't' }, label), el('div', { class: 's' }, hint)));
    }
  } else if (state.view === 'memory') {
    const episodes = state.memory?.episodes ?? [];
    for (const episode of episodes.slice(0, 20)) {
      rows.push(el('div', {
        class: 'row-item',
        onclick: () => { openRight(`${episode.kind} · ${episode.outcome.status}`, memoryDetail(episode)); },
      }, el('div', { class: 't' }, episode.task?.brief?.slice(0, 40) || episode.episodeId),
        el('div', { class: 's' }, `${rewardText(episode)} · step ${episode.actions.steps}`)));
    }
    if (episodes.length === 0) rows.push(el('div', { class: 'empty' }, '还没有 Episode'));
  } else {
    rows.push(el('div', { class: 'empty' }, '设置项在中间面板'));
  }
  for (const row of rows) box.append(row);
}

/* ---------------------------------- 主区 ---------------------------------- */

function render() {
  renderSidebar();
  renderMain();
  renderApprovalPopup();
}

function renderMain() {
  // 滚动锚定：重建 DOM 前记住位置，若读者原本就在底部才跟着到底。
  // 对话在 .flow 里滚，面板（Agent/任务图/运行）在 .panel 里滚，两者都要保住位置。
  const oldScroller = document.querySelector('.flow') || document.querySelector('.panel');
  const prev = oldScroller
    ? {
        top: oldScroller.scrollTop ?? 0,
        atBottom: (oldScroller.scrollHeight ?? 0) - (oldScroller.scrollTop ?? 0) - (oldScroller.clientHeight ?? 0) < 48,
      }
    : null;

  const main = $('#main');
  main.textContent = '';
  main.setAttribute?.('data-hero', '0');
  main.append(topbar());
  if (state.view === 'chat') main.append(renderChat());
  else if (state.view === 'graph') main.append(renderGraph());
  else if (state.view === 'runs') main.append(renderRuns());
  else if (state.view === 'editor') main.append(renderAgents());
  else if (state.view === 'plugins') main.append(renderPlugins());
  else if (state.view === 'memory') main.append(renderMemory());
  else if (state.view === 'cards') main.append(renderCards());
  else if (state.view === 'terminal') main.append(renderTerminal());
  else main.append(renderAppSettings());

  const scroller = document.querySelector('.flow') || document.querySelector('.panel');
  if (scroller && prev) scroller.scrollTop = prev.atBottom ? scroller.scrollHeight : prev.top;
  updateTitlebarTitle();
}

function topbar() {
  const bar = el('div', { class: 'topbar' });
  bar.append(el('span', { class: 'title' }, viewTitleText()));
  bar.append(el('span', { class: 'spacer' }));

  if (state.view === 'chat') {
    const session = state.sessions.find((item) => item.id === state.sessionId);
    bar.append(el('span', { class: 'chip', 'data-tone': 'accent', title: '工作模式' }, modeLabelOf(sessionMode())));
    if (session && state.advancedInfo) bar.append(el('span', { class: 'chip' }, session.id.slice(0, 16)));
    bar.append(el('span', { class: 'chip', 'data-tone': state.chat.running ? 'accent' : null }, state.chat.running ? '执行中' : '空闲'));
    if (session) bar.append(el('button', { class: 'ghost-btn', onclick: showSessionInfo }, '会话信息'));
    bar.append(el('button', { class: 'ghost-btn', onclick: showContextInspector }, '上下文'));
    if (session && sessionMode() === 'long-horizon') {
      bar.append(el('button', { class: 'ghost-btn', onclick: () => go('runs') }, '任务'));
    }
  }

  if (state.view === 'runs' && state.runId) {
    bar.append(el('button', { class: 'ghost-btn', onclick: () => startBaseline(state.runId) }, '跑基线对照'));
  }

  if (state.view === 'editor') {
    bar.append(el('button', { class: 'ghost-btn', onclick: saveAgents }, '保存 Agent'));
  }

  if (state.view === 'settings') {
    bar.append(el('button', { class: 'ghost-btn', onclick: () => desktopCall('about') }, '关于'));
  }

  // 桌面端的侧栏开关在标题栏里；浏览器里仍放在顶栏
  if (!DESKTOP) bar.append(el('button', { class: 'icon-btn', title: '收起/展开侧栏 (Ctrl+B)', onclick: toggleSidebar }, '☰'));
  return bar;
}

function viewTitleText() {
  if (state.view === 'chat') {
    const session = state.sessions.find((item) => item.id === state.sessionId);
    if (!session) return '对话';
    // 服务端对空会话的标题就是 id；这一刻它就是"新对话"
    return session.title && session.title !== session.id ? session.title : '新对话';
  }
  if (state.view === 'graph') return state.graph ? `任务图 · ${state.graph.id}` : '任务图';
  if (state.view === 'runs') {
    const run = state.runs.find((item) => item.id === state.runId);
    return run ? `任务 · ${run.id}` : '任务';
  }
  return VIEW_TITLE[state.view] || '设置';
}

function toggleSidebar() {
  state.collapsed = !state.collapsed;
  $('#frame').dataset.sidebar = state.collapsed ? 'collapsed' : 'expanded';
  applyViewport();
}

/** 窄屏：侧栏是抽屉，配一层遮罩；宽屏：遮罩永远不出现 */
function applyViewport() {
  const scrim = document.querySelector('#scrim');
  if (!scrim) return;
  const drawer = (window.innerWidth || 0) <= 900 && !state.collapsed;
  scrim.className = drawer ? 'show' : '';
}

/* ---------------------------------- 对话 ---------------------------------- */

function renderChat() {
  const wrap = el('div', { style: 'flex:1; display:flex; flex-direction:column; min-height:0' });
  if (sessionMode() === 'long-horizon') wrap.append(taskTrail());
  const flow = el('div', { class: 'flow' });
  const inner = el('div', { class: 'flow-inner', id: 'flow-inner' });
  flow.append(inner);
  wrap.append(flow, composer());
  renderFlow(inner);
  return wrap;
}

/** 聊天上方的"轨迹行"：长程任务的角色/任务入口都在这里，不再散落在侧栏 */
function taskTrail() {
  const task = state.chat.task;
  const nodes = task?.graph?.nodes ?? [];
  const mcpCount = nodes.reduce((sum, node) => sum + (node.mcpTools?.length ?? 0), 0);
  const status = task?.status || (task ? 'planned' : 'idle');
  const tone = status === 'completed' ? 'ok' : status === 'failed' ? 'err' : status === 'running' ? 'run' : null;
  return el('div', { class: 'chat-trail', 'data-state': status },
    el('span', { class: 'trail-tag' }, '长程任务'),
    task
      ? el('span', { class: 'badge trail-status', 'data-tone': tone }, status)
      : el('span', { class: 'hint-line' }, '还没有任务'),
    task
      ? el('span', { class: 'trail-fact' }, `${nodes.length} 个角色 · ${mcpCount} MCP${task.runId ? ` · ${task.runId}` : ''}`)
      : el('span', { class: 'trail-fact' }, '对系统 agent 说目标，它会用 task_plan 编排角色'),
    el('span', { class: 'spacer' }),
    el('button', {
      class: 'ghost-btn', type: 'button', disabled: task ? null : '1', title: '打开角色工作流',
      onclick: openTaskView,
    }, '任务视图'),
    el('button', {
      class: 'ghost-btn', type: 'button', disabled: task ? null : '1', title: '打开第一个角色的配置',
      onclick: openRoleConfig,
    }, '角色配置'),
    el('button', {
      class: 'ghost-btn', type: 'button', title: '重新读取任务文件',
      onclick: () => { void loadChatTask(); },
    }, '刷新'));
}

async function loadChatTask() {
  if (!state.sessionId || sessionMode() !== 'long-horizon') {
    state.chat.task = null;
    renderMain();
    return;
  }
  try {
    const data = await api(`/api/sessions/${state.sessionId}/task`);
    state.chat.task = data.task ?? null;
  } catch {
    state.chat.task = null;
  }
  renderMain();
}

function openTaskView() {
  const task = state.chat.task;
  if (!task?.graph) return toast('系统 agent 还没有编排任务', true);
  state.graph = task.graph;
  state.graphPath = task.path;
  state.graphNodeId = null;
  go('graph');
}

function openRoleConfig() {
  const task = state.chat.task;
  if (!task?.graph?.nodes?.length) return toast('系统 agent 还没有编排角色', true);
  state.graph = task.graph;
  state.graphPath = task.path;
  const node = task.graph.nodes[0];
  state.graphNodeId = node.id;
  go('graph');
  openNodeHarness(node, state.graph, runForGraph(state.graph));
}

function emptyChat() {
  return {
    nodes: [], live: '', reasoning: '', approvals: [], questions: [], running: false, es: null,
    mode: state.defaultMode || 'standard', model: state.defaultModel || '',
    permission: 'workspace-write', reasoningEffort: undefined, task: null,
  };
}

/** 把正在流式输出的文本收成正式节点：模型每段话都必须在时间线上留下位置 */
function commitLive() {
  const text = state.chat.live;
  state.chat.live = '';
  if (text.trim()) state.chat.nodes.push({ kind: 'message', role: 'assistant', content: text });
}

/** 思考默认收起：流式时只显示"思考中"，回合结束后作为一条可展开的卡片留在时间线 */
function commitReasoning() {
  const text = state.chat.reasoning;
  state.chat.reasoning = '';
  if (text.trim()) state.chat.nodes.push({ kind: 'thinking', text, open: false });
}

function findToolNode(callId) {
  return state.chat.nodes.find((node) => node.kind === 'tool' && node.id === callId) || null;
}

/** 工具卡的小图标：不用图标库，靠字形区分"读/写/搜/跑/编排" */
const TOOL_GLYPHS = {
  read: '▤', write: '✎', edit: '✎', glob: '⌕', grep: '⌕', exports: '⇪',
  shell: '⌘', pwsh: '⌘', bash: '⌘', todo: '☑', ptc: '{}',
  task_plan: '◇', task_run: '▶', task_status: '◈',
};
const toolGlyph = (name) => TOOL_GLYPHS[name] || '⚙';

/** 参数预览：能解析就压成一行 key:value，解析不了就原样截断 */
function previewToolArgs(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  try {
    const parsed = JSON.parse(text);
    const parts = Object.entries(parsed).slice(0, 3).map(([key, value]) => {
      const rendered = typeof value === 'string' ? value : JSON.stringify(value);
      return `${key}: ${rendered.length > 44 ? `${rendered.slice(0, 44)}…` : rendered}`;
    });
    return parts.join(' · ');
  } catch {
    return text.length > 90 ? `${text.slice(0, 90)}…` : text;
  }
}

function formatMs(ms) {
  if (ms === undefined || ms === null) return '';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

const toolLines = (text) => String(text || '').split('\n').length;
const toolChars = (text) => String(text || '').length;

async function copyText(text) {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      await navigator.clipboard.writeText(String(text ?? ''));
      toast('已复制');
      return;
    }
  } catch { /* 落到下面的提示 */ }
  toast('当前环境不支持剪贴板', true);
}

/** 「放大」= 右栏全高详情：工具输出很长时，对话里不展开也可以完整读 */
function openToolDetail(call) {
  const content = call.output || '执行中…';
  const meta = `${call.state === 'error' ? '失败' : call.state === 'ok' ? '完成' : '执行中'} · ${toolLines(content)} 行 · ${toolChars(content)} 字符`;
  openRight(
    `工具输出 · ${call.name}`,
    el('div', { class: 'tool-detail' },
      el('div', { class: 'tool-detail-bar' },
        el('span', { class: 'hint-line' }, meta),
        el('span', { class: 'spacer' }),
        el('button', { class: 'ghost-btn', onclick: () => copyText(content) }, '复制')),
      el('pre', { class: 'mono tool-detail-body' }, content)),
  );
}

/** 同一个 callId 只允许一个工具卡：SSE 重连/重复事件不能产生两张 */
function pushToolNode(call) {
  const existing = findToolNode(call.id);
  if (existing) {
    if (call.name) existing.name = call.name;
    if (call.arguments !== undefined) existing.arguments = call.arguments;
    if (existing.startedAt === undefined) existing.startedAt = Date.now();
    return existing;
  }
  const node = {
    kind: 'tool', id: call.id, name: call.name, arguments: call.arguments || '',
    // 工具调用默认收起：不点开只占一行，点了才看完整参数/输出
    state: 'run', output: '', open: false, startedAt: Date.now(), ms: null,
  };
  state.chat.nodes.push(node);
  return node;
}

/**
 * 用投影出来的可见面重建时间线：assistant.toolCalls + 对应 tool 结果 → 一个工具卡。
 * 长程任务的进度事件不在可见面里，但有 seq：按 seq 与消息合并排序，时间线才是对的。
 */
function applyHistory(data) {
  state.chat.mode = data.mode || state.defaultMode || 'standard';
  state.chat.model = data.model || state.chat.model || state.defaultModel;
  if (data.settings) {
    state.chat.permission = data.settings.permission || 'workspace-write';
    state.chat.reasoningEffort = data.settings.reasoningEffort;
  }
  const results = new Map();
  for (const message of data.messages || []) {
    if (message.role === 'tool') results.set(message.toolCallId, message);
  }

  const entries = (data.messages || []).map((message) => ({ seq: message.seq ?? 0, message }));
  for (const progress of data.progress || []) {
    entries.push({ seq: progress.seq ?? 0, progress });
  }
  for (const thought of data.thoughts || []) {
    entries.push({ seq: thought.seq ?? 0, thought });
  }
  entries.sort((a, b) => a.seq - b.seq);

  const nodes = [];
  const claimed = new Set();
  for (const entry of entries) {
    if (entry.progress) {
      nodes.push({ kind: 'mode', ...entry.progress });
      continue;
    }
    if (entry.thought) {
      nodes.push({ kind: 'thinking', text: entry.thought.text, open: false });
      continue;
    }
    const message = entry.message;
    if (message.role === 'user') {
      nodes.push({ kind: 'message', role: 'user', content: message.content });
    } else if (message.role === 'assistant') {
      if (message.content) nodes.push({ kind: 'message', role: 'assistant', content: message.content });
      for (const call of message.toolCalls || []) {
        claimed.add(call.id);
        const result = results.get(call.id);
        nodes.push({
          kind: 'tool', id: call.id, name: call.name, arguments: call.arguments,
          state: result ? (result.isError ? 'error' : 'ok') : 'run',
          output: result ? result.content : '',
          // 工具默认收起；失败才自动打开，点标题可以展开任何一条
          open: Boolean(result?.isError),
          startedAt: undefined,
          ms: null,
        });
      }
    }
  }
  // 兜底：有结果却没有对应调用的（被压缩掉的旧步骤），也要让结果可见
  for (const [callId, message] of results) {
    if (claimed.has(callId)) continue;
    nodes.push({
      kind: 'tool', id: callId, name: 'tool', arguments: '',
      state: message.isError ? 'error' : 'ok', output: message.content,
      open: Boolean(message.isError),
      startedAt: undefined, ms: null,
    });
  }

  state.chat.nodes = nodes;
  state.chat.live = '';
  state.chat.reasoning = '';
  state.chat.running = Boolean(data.running);
}

/** 新对话主视觉：DSH 的"探索未至之境"位置，换成点阵艺术字（点它就开始新对话） */
function heroNode() {
  const hero = el('button', {
    class: 'hero-art',
    type: 'button',
    title: '彩蛋：点八次',
    html: HERO_SVG,
    onclick: () => heroEgg(),
  });
  return el('div', { class: 'hero-wrap' }, hero);
}

function renderFlow(inner) {
  inner.textContent = '';
  if (!state.sessionId) {
    $('#main')?.setAttribute?.('data-hero', '1');
    inner.append(heroNode());
    return;
  }
  const chat = state.chat;
  const showHero = chat.nodes.length === 0 && !chat.live && !chat.reasoning && chat.approvals.length === 0;
  $('#main')?.setAttribute?.('data-hero', showHero ? '1' : '0');
  if (showHero) {
    inner.append(heroNode());
  }
  for (const node of chat.nodes) {
    if (node.kind === 'tool') inner.append(toolNode(node));
    else if (node.kind === 'thinking') inner.append(thinkingNode(node));
    else if (node.kind === 'mode') inner.append(modeNode(node));
    else inner.append(chatMessageNode(node));
  }
  if (chat.reasoning) {
    inner.append(thinkingNode({ text: chat.reasoning, open: false, live: true }));
  }
  if (chat.live) {
    inner.append(el('div', { class: 'node node-assistant' }, md(el('div', { class: 'md', id: 'live-md' }), chat.live)));
  }
  // 审批是弹窗（renderApprovalPopup），时间线里不重复一张卡
}

function chatMessageNode(message) {
  if (message.role === 'user') {
    return el('div', { class: 'node node-user' }, el('div', { class: 'bubble' }, message.content));
  }
  return el('div', { class: 'node node-assistant' }, md(el('div', { class: 'md' }), message.content));
}

/** 思考卡：默认收起；流式时显示"思考中"，结束后留一行可展开 */
function thinkingNode(node) {
  const open = node.open === true;
  const text = node.text || '';
  return el('div', { class: 'node node-thinking' },
    el('div', { class: 'think', 'data-open': open ? '1' : '0', 'data-live': node.live ? '1' : null },
      el('div', {
        class: 'think-head',
        role: 'button',
        title: open ? '点击收起思考' : '点击展开思考',
        onclick: () => { node.open = !open; renderMain(); },
      },
        el('span', { class: 'glyph' }, '◇'),
        el('span', { class: 'label' }, node.live ? '思考中…' : '思考'),
        el('span', { class: 'chars' }, `${toolChars(text)} 字`),
        el('span', { class: 'chev', 'data-open': open ? '1' : '0' }, '⌄')),
      el('div', { class: 'think-body' },
        el('div', { class: 'think-body-inner' },
          el('pre', {}, text || '…')))));
}

function toolNode(call) {
  const open = call.open !== false;
  const content = call.output || '';
  const status = call.state === 'error' ? '失败' : call.state === 'ok' ? '完成' : '执行中';
  return el('div', { class: 'node node-tool' },
    el('div', {
      class: 'tool',
      'data-state': call.state || 'run',
      'data-open': open ? '1' : '0',
      'data-live': call.state === 'run' ? '1' : null,
    },
      el('div', {
        class: 'tool-head',
        role: 'button',
        'aria-expanded': open ? 'true' : 'false',
        title: open ? '点击收起' : '点击展开',
        onclick: () => { call.open = !open; renderMain(); },
      },
        el('span', { class: 'glyph' }, toolGlyph(call.name)),
        el('span', { class: 'name' }, call.name),
        el('span', { class: 'args' }, previewToolArgs(call.arguments)),
        el('span', { class: 'spacer' }),
        call.ms !== null && call.ms !== undefined ? el('span', { class: 'dur' }, formatMs(call.ms)) : null,
        el('span', { class: 'status' }, status),
        el('span', { class: 'chev', 'data-open': open ? '1' : '0' }, '⌄')),
      el('div', { class: 'tool-body' },
        el('div', { class: 'tool-body-inner' },
          el('div', { class: 'tool-bar' },
            el('span', { class: 'count' }, `${toolLines(content)} 行 · ${fmt(toolChars(content))} 字符`),
            el('span', { class: 'spacer' }),
            el('button', {
              class: 'tool-copy',
              type: 'button',
              title: '复制完整输出',
              onclick: (event) => { event?.stopPropagation?.(); copyText(content); },
            }, '复制'),
            el('button', {
              class: 'tool-zoom',
              type: 'button',
              title: '在右栏放大查看',
              onclick: (event) => { event?.stopPropagation?.(); openToolDetail(call); },
            }, '⤢ 放大')),
          el('pre', {}, content || '执行中…')))));
}

/** 长程任务的阶段进度：一行一条，不冒充消息（它不在模型历史里） */
function modeNode(progress) {
  const glyphs = { align: '◎', plan: '◇', run: '▶', done: '✓', error: '✗' };
  const glyph = glyphs[progress.phase] || '·';
  return el('div', { class: 'node node-mode' },
    el('div', { class: `mode-line mode-${progress.phase || 'run'}` },
      el('span', { class: 'glyph' }, glyph),
      el('span', { class: 'text' }, progress.text || '')));
}

function renderApprovalPopup() {
  const root = $('#modal-root');
  if (!root) return;
  root.textContent = '';
  if (state.chat.questions.length > 0) {
    $('#frame')?.setAttribute?.('data-approval', '1');
    root.append(questionDialog(state.chat.questions[0]));
    return;
  }
  const list = state.chat.approvals;
  if (list.length === 0) {
    if (state.palette) {
      $('#frame')?.setAttribute?.('data-approval', '1');
      root.append(paletteDialog());
      return;
    }
    $('#frame')?.removeAttribute?.('data-approval');
    return;
  }
  $('#frame')?.setAttribute?.('data-approval', '1');
  const approval = list[0];
  const args = typeof approval.args === 'string'
    ? approval.args
    : approval.args ? JSON.stringify(approval.args, null, 2) : '';
  root.append(el('div', { class: 'approval-layer' },
    el('div', { class: 'approval-dialog' },
      el('div', { class: 't' }, `⚠ 需要批准${list.length > 1 ? `（1/${list.length}）` : ''}`),
      el('div', { class: 'hint' }, approval.displayReason || approval.tool || '工具请求执行'),
      args ? el('pre', { class: 'approval-args' }, args) : null,
      el('div', { class: 'actions' },
        el('button', { class: 'btn-ok', onclick: () => decide(approval.callId, true) }, '允许一次'),
        approval.allowMatch ? el('button', {
          class: 'btn-ok',
          title: `白名单：${approval.tool} · ${approval.allowMatch}`,
          onclick: () => allowAlways(approval),
        }, '总是允许') : null,
        el('button', { class: 'btn-no', onclick: () => decide(approval.callId, false) }, '拒绝')))));
}

async function allowAlways(approval) {
  if (!approval.allowMatch) {
    toast('这类调用无法提炼成白名单，只能用一次', true);
    return;
  }
  try {
    await api('/api/approvals', {
      method: 'POST',
      body: { tool: approval.tool, match: approval.allowMatch, note: '从审批弹窗加入' },
    });
    toast(`已加入白名单：${approval.tool} · ${approval.allowMatch}`);
    await loadApprovalRules();
    await decide(approval.callId, true);
  } catch (error) {
    toast(error && error.message ? error.message : String(error), true);
  }
}

async function loadApprovalRules() {
  try {
    const data = await api('/api/approvals');
    state.approvalRules = data.rules ?? [];
  } catch {
    state.approvalRules = [];
  }
}

/** DSH 式询问框：选项能点就点，也可以自己写一句；一次只问一个 */
function questionDialog(question) {
  const picked = question.picked ?? [];
  const options = question.options ?? [];
  const optionNodes = options.map((option, index) => {
    if (question.multiSelect) {
      return el('label', { class: 'question-option' },
        el('input', {
          type: 'checkbox',
          checked: picked.includes(option.label) ? '1' : null,
          onchange: () => {
            const next = new Set(question.picked ?? []);
            if (next.has(option.label)) next.delete(option.label);
            else next.add(option.label);
            question.picked = [...next];
            render();
          },
        }),
        el('span', {}, option.label),
        option.description ? el('small', {}, option.description) : null);
    }
    return el('button', {
      class: 'question-option',
      type: 'button',
      onclick: () => answerQuestion(question.questionId, { selected: [option.label] }),
    }, el('span', {}, `${index + 1}. ${option.label}`), option.description ? el('small', {}, option.description) : null);
  });

  const input = el('input', {
    id: 'question-custom',
    class: 'question-input',
    placeholder: options.length > 0 ? '也可以自己写一句（可选）' : '输入回答',
    value: question.custom ?? '',
    oninput: (event) => { question.custom = event.target.value; },
    onkeydown: (event) => {
      if (event.key === 'Enter') submitQuestion(question);
    },
  });
  const submit = el('button', { class: 'btn-ok', type: 'button', onclick: () => submitQuestion(question) }, '提交');
  const skip = el('button', { class: 'btn-no', type: 'button', onclick: () => answerQuestion(question.questionId, { skipped: true }) }, '跳过');

  return el('div', { class: 'approval-layer' },
    el('div', { class: 'approval-dialog question-dialog' },
      el('div', { class: 't' }, `❓ ${question.header || '需要对齐'}`),
      el('div', { class: 'question-title' }, question.question),
      options.length > 0 ? el('div', { class: 'question-options' }, ...optionNodes) : null,
      input,
      el('div', { class: 'actions' }, skip, submit)));
}

function submitQuestion(question) {
  const input = document.getElementById('question-custom');
  const answer = input?.value?.trim();
  const selected = question.multiSelect ? (question.picked ?? []) : undefined;
  if (!answer && (!selected || selected.length === 0)) {
    toast('选一个选项，或者写一句回答', true);
    return;
  }
  const body = {};
  if (answer) body.answer = answer;
  if (selected?.length) body.selected = selected;
  answerQuestion(question.questionId, body);
}

async function answerQuestion(questionId, body) {
  state.chat.questions = state.chat.questions.filter((item) => item.questionId !== questionId);
  render();
  try {
    await api(`/api/sessions/${state.sessionId}/question/${questionId}`, { method: 'POST', body });
  } catch (error) {
    toast(error && error.message ? error.message : String(error), true);
  }
}

/* ------------------------------ 命令面板（Ctrl+K） ------------------------------ */

function openPalette() {
  if (state.chat.questions.length > 0 || state.chat.approvals.length > 0) return;
  state.palette = { query: '', index: 0 };
  render();
  setTimeout(() => document.getElementById('palette-input')?.focus?.(), 0);
}

function closePalette() {
  state.palette = null;
  render();
}

function paletteActions() {
  const actions = [
    { id: 'new', label: '新建会话', hint: 'Ctrl+N', run: () => newSession() },
    { id: 'chat', label: '回到对话', hint: '对话', run: () => go('chat') },
    { id: 'graph', label: '任务图', hint: '任务', run: () => go('graph') },
    { id: 'runs', label: '运行记录', hint: '运行', run: () => go('runs') },
    { id: 'agent', label: 'Agent 配置', hint: '标准 / PTC / 长程', run: () => go('editor') },
    { id: 'plugins', label: '插件', hint: '开关 / 创建', run: () => go('plugins') },
    { id: 'settings', label: '应用设置', hint: 'Ctrl+,', run: () => go('settings') },
  ];
  if (sessionMode() === 'long-horizon' && state.chat.task) {
    actions.push(
      { id: 'task', label: '长程任务视图', hint: '任务', run: openTaskView },
      { id: 'agent', label: 'Agent 配置', hint: '标准 / PTC / 长程', run: () => go('editor') },
    );
  }
  for (const session of state.sessions.slice(0, 10)) {
    actions.push({
      id: `session:${session.id}`,
      label: `切换到会话：${sessionLabel(session)}`,
      hint: session.mode ?? '会话',
      run: () => openSession(session.id),
    });
  }
  return actions;
}

function paletteDialog() {
  const palette = state.palette;
  const actions = paletteActions();
  const query = palette.query.trim().toLowerCase();
  const filtered = actions.filter((item) => !query || `${item.label} ${item.hint}`.toLowerCase().includes(query));
  const index = Math.max(0, Math.min(palette.index, filtered.length - 1));
  palette.index = index;

  const input = el('input', {
    id: 'palette-input',
    class: 'palette-input',
    placeholder: '搜索会话或动作…',
    value: palette.query,
    oninput: (event) => {
      palette.query = event.target.value;
      palette.index = 0;
      render();
      setTimeout(() => document.getElementById('palette-input')?.focus?.(), 0);
    },
    onkeydown: (event) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        palette.index = Math.min(index + 1, Math.max(filtered.length - 1, 0));
        render();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        palette.index = Math.max(index - 1, 0);
        render();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        const item = filtered[index];
        if (item) {
          closePalette();
          item.run();
        }
      } else if (event.key === 'Escape') {
        event.preventDefault();
        closePalette();
      }
    },
  });

  return el('div', { class: 'approval-layer palette-layer', onclick: (event) => { if (event.target === event.currentTarget) closePalette(); } },
    el('div', { class: 'palette-dialog' },
      el('div', { class: 'palette-head' }, el('span', {}, '⌘ 快速切换'), el('span', { class: 'hint-line' }, 'Ctrl+K')),
      input,
      el('div', { class: 'palette-list' },
        ...(filtered.length === 0
          ? [el('div', { class: 'empty' }, '没有匹配的动作')]
          : filtered.map((item, i) => el('button', {
            class: 'palette-item',
            type: 'button',
            'data-active': i === index ? '1' : '0',
            onmousemove: () => { palette.index = i; },
            onclick: () => { closePalette(); item.run(); },
          }, el('span', { class: 't' }, item.label), el('span', { class: 'hint-line' }, item.hint)))))));
}

function composer() {
  const box = el('div', { class: 'composer' });
  const textarea = el('textarea', {
    placeholder: '欢迎回来，指挥员同志，让我们构建什么',
    onkeydown: (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); send(); }
    },
  });
  // 自动增高，但封顶后内部滚动 —— 否则输入框会一路把中栏顶上去
  textarea.addEventListener('input', () => {
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(220, Math.max(64, textarea.scrollHeight || 64))}px`;
  });
  const sendBtn = el('button', { class: 'send-btn', onclick: send }, '发送');

  const modeOptions = state.modes.length ? state.modes : [{ id: 'standard', label: '标准模式' }];
  const modelOptions = [...new Set([sessionModel(), ...state.models].filter(Boolean))];
  const modeSelect = el('select', {
    title: '工作模式（切换会新建会话）',
    onchange: (event) => switchMode(event.target.value),
  }, ...modeOptions.map((mode) => el('option', { value: mode.id, selected: mode.id === sessionMode() ? '1' : null }, mode.label)));

  const modelSelect = modelOptions.length > 0
    ? el('select', {
        title: '模型（切换会新建会话）',
        onchange: (event) => switchModel(event.target.value),
      }, ...modelOptions.map((model) => el('option', { value: model, selected: model === sessionModel() ? '1' : null }, model)))
    : el('span', { class: 'hint-line' }, `模型 ${sessionModel() || '默认'}`);

  const workspaceChip = el('button', {
    class: 'composer-workspace',
    type: 'button',
    title: state.workspace ? `切换工作区（当前：${state.workspace.path}）` : '切换工作区',
    onclick: switchWorkspace,
  }, state.workspace ? state.workspace.title : '工作区');

  const permissionSelect = el('select', {
    title: 'Agent 权限（当前会话立即生效）',
    onchange: (event) => switchPermission(event.target.value),
  }, ...[
    ['read-only', '只读'],
    ['workspace-write', '工作区可写'],
    ['danger-full-access', '完全访问'],
  ].map(([value, label]) => el('option', { value, selected: state.chat.permission === value ? '1' : null }, label)));

  const effortSelect = el('select', {
    title: '推理强度（当前会话立即生效）',
    onchange: (event) => switchReasoningEffort(event.target.value),
  }, ...[
    ['', '默认推理'],
    ['low', '低'],
    ['medium', '中'],
    ['high', '高'],
  ].map(([value, label]) => el('option', {
    value,
    selected: (state.chat.reasoningEffort ?? '') === value ? '1' : null,
  }, label)));

  box.append(el('div', { class: 'composer-inner' },
    el('div', { class: 'composer-box' }, textarea,
      el('div', { class: 'composer-bar' },
        el('span', { class: 'spacer' }),
        el('span', { class: 'hint-line' }, 'Ctrl+K 命令 · Ctrl+Enter 发送'),
        sendBtn),
      el('div', { class: 'composer-selectors composer-selectors-primary' },
        el('label', { class: 'sel', title: '工作模式' }, el('span', {}, '模式'), modeSelect),
        el('label', { class: 'sel', title: '模型' }, el('span', {}, '模型'), modelSelect),
        el('label', { class: 'sel', title: '工作区' }, el('span', {}, '工作区'), workspaceChip),
        el('label', { class: 'sel', title: '权限' }, el('span', {}, '权限'), permissionSelect),
        el('label', { class: 'sel', title: '推理强度' }, el('span', {}, '推理'), effortSelect),
        el('span', { class: 'spacer' }),
        el('button', {
          class: 'agent-badge',
          type: 'button',
          title: '打开 Agent 配置',
          onclick: () => go('editor'),
        }, `Agent · ${state.agents[sessionMode()]?.backend || 'llm'}`))),
    el('div', { class: 'hint-line' }, state.chat.running ? '执行中…' : '')));
  setTimeout(() => textarea.focus(), 0);
  return box;
}

async function updateSessionSettings(body, note) {
  if (!state.sessionId) return;
  try {
    const data = await api(`/api/sessions/${state.sessionId}/settings`, { method: 'POST', body });
    state.chat.permission = data.settings?.permission || state.chat.permission;
    state.chat.reasoningEffort = data.settings?.reasoningEffort ?? undefined;
    render();
    if (note) toast(note);
  } catch (error) {
    toast(error && error.message ? error.message : String(error), true);
    render();
  }
}

function switchPermission(permission) {
  if (!permission || permission === state.chat.permission) return;
  const labels = { 'read-only': '只读', 'workspace-write': '工作区可写', 'danger-full-access': '完全访问' };
  void updateSessionSettings({ permission }, `权限：${labels[permission] ?? permission}`);
}

function switchReasoningEffort(value) {
  const reasoningEffort = value || null;
  if ((reasoningEffort ?? undefined) === state.chat.reasoningEffort) return;
  void updateSessionSettings({ reasoningEffort }, reasoningEffort ? `推理强度：${value}` : '推理强度：默认');
}

/** 模式/模型是会话属性：切换=开一个新会话，避免半路换引擎把上下文弄乱 */
async function startSession(options, note) {
  try {
    const { id } = await api('/api/sessions', { method: 'POST', body: options });
    await loadSessions();
    openSession(id);
    go('chat');
    if (note) toast(note);
  } catch (error) {
    toast(error && error.message ? error.message : String(error), true);
  }
}

function switchMode(mode) {
  if (!mode || mode === sessionMode()) return;
  void startSession({ mode, model: sessionModel() }, `已切换到${modeLabelOf(mode)}（新会话）`);
}

function switchModel(model) {
  if (!model || model === sessionModel()) return;
  void startSession({ mode: sessionMode(), model }, `已切换到模型 ${model}（新会话）`);
}

async function switchWorkspace() {
  if (!window.adm || typeof window.adm.pickDirectory !== 'function' || typeof window.adm.saveConfig !== 'function') {
    toast('工作区切换只在桌面端可用（浏览器里用 --workspace 启动）', true);
    return;
  }
  try {
    const config = await window.adm.getConfig();
    const picked = await window.adm.pickDirectory();
    if (!picked || picked === config.workspace) return;
    toast('正在切换工作区并重启服务…');
    await window.adm.saveConfig({ ...config, workspace: picked });
  } catch (error) {
    toast(error && error.message ? error.message : String(error), true);
  }
}

async function newSession(mode) {
  const chosen = typeof mode === 'string' && mode ? mode : sessionMode();
  try {
    const { id } = await api('/api/sessions', {
      method: 'POST',
      body: { mode: chosen, model: sessionModel() || state.defaultModel },
    });
    await loadSessions();
    openSession(id);
    go('chat');
  } catch (error) {
    toast(error && error.message ? error.message : String(error), true);
  }
}

async function loadSessions() {
  const { sessions } = await api('/api/sessions');
  state.sessions = sessions;
  renderSidebar();
}

function openSession(id) {
  if (state.chat.es) state.chat.es.close();
  state.sessionId = id;
  state.chat = emptyChat();
  const session = state.sessions.find((item) => item.id === id);
  state.chat.mode = session?.mode || state.defaultMode;
  state.chat.model = session?.model || state.defaultModel;
  render();
  connectSession(id);
  void loadChatTask();
}

function connectSession(id) {
  const es = new EventSource(withToken(`/api/sessions/${id}/stream`));
  state.chat.es = es;

  es.addEventListener('history', (event) => {
    applyHistory(JSON.parse(event.data));
    renderMain();
    if (sessionMode() === 'long-horizon') void loadChatTask();
  });

  // assistant/message 是"这一步的文本已经定稿"的唯一信号。
  // 只靠 text 增量的话，收尾时 status=false 一清空，最终回答就消失了。
  es.addEventListener('event', (event) => {
    const payload = JSON.parse(event.data);
    if (payload.type === 'mode/progress') {
      // 编排工具在会话里追加进度事件：按 seq 去重后插进时间线
      if (!state.chat.nodes.some((node) => node.kind === 'mode' && node.seq === payload.seq)) {
        state.chat.nodes.push({ kind: 'mode', seq: payload.seq, ...payload.data });
      }
      renderMain();
      return;
    }
    if (payload.type === 'mode/graph' || payload.type === 'mode/run') {
      void loadChatTask();
      return;
    }
    if (payload.type !== 'assistant/message') return;
    const message = payload.data?.message ?? {};
    if (!message.content) return;
    commitReasoning();
    state.chat.live = '';
    state.chat.nodes.push({ kind: 'message', role: 'assistant', content: message.content });
    renderMain();
  });

  es.addEventListener('text', (event) => {
    const flow = document.querySelector('.flow');
    const atBottom = flow ? (flow.scrollHeight ?? 0) - (flow.scrollTop ?? 0) - (flow.clientHeight ?? 0) < 48 : true;
    state.chat.live += JSON.parse(event.data).delta;
    const live = document.getElementById('live-md');
    if (live) {
      md(live, state.chat.live);
      if (atBottom && flow) flow.scrollTop = flow.scrollHeight;
    } else renderMain();
  });

  es.addEventListener('reasoning', (event) => {
    state.chat.reasoning += JSON.parse(event.data).delta;
    renderMain();
  });

  es.addEventListener('tool-start', (event) => {
    commitLive();
    commitReasoning();
    pushToolNode(JSON.parse(event.data).call);
    renderMain();
  });

  es.addEventListener('tool-result', (event) => {
    const { result } = JSON.parse(event.data);
    const call = findToolNode(result.callId) ?? pushToolNode({ id: result.callId, name: result.name, arguments: '' });
    call.state = result.isError ? 'error' : 'ok';
    call.output = result.content;
    call.ms = call.startedAt === undefined ? null : Math.max(0, Date.now() - call.startedAt);
    // 工具默认收起（点标题展开）；失败才自动打开
    call.open = Boolean(result.isError);
    renderMain();
  });

  es.addEventListener('approval', (event) => {
    const approval = JSON.parse(event.data);
    // 每个 callId 一个槽位：并行两个需审批的调用不能互相覆盖；弹窗一次显示一个
    state.chat.approvals = state.chat.approvals.filter((item) => item.callId !== approval.callId);
    state.chat.approvals.push(approval);
    render();
  });

  // 长程任务阶段进度：只推进 UI，不写进模型历史
  es.addEventListener('mode-event', (event) => {
    const progress = JSON.parse(event.data);
    state.chat.nodes.push({ kind: 'mode', ...progress });
    renderMain();
  });

  es.addEventListener('approval-expired', (event) => {
    const { callId } = JSON.parse(event.data);
    state.chat.approvals = state.chat.approvals.filter((item) => item.callId !== callId);
    render();
  });

  es.addEventListener('settings', (event) => {
    const settings = JSON.parse(event.data);
    if (settings.permission) state.chat.permission = settings.permission;
    state.chat.reasoningEffort = settings.reasoningEffort ?? undefined;
    render();
  });

  es.addEventListener('question', (event) => {
    const question = JSON.parse(event.data);
    state.chat.questions = state.chat.questions.filter((item) => item.questionId !== question.questionId);
    state.chat.questions.push({ ...question, picked: [] });
    render();
  });

  es.addEventListener('question-expired', (event) => {
    const { questionId } = JSON.parse(event.data);
    state.chat.questions = state.chat.questions.filter((item) => item.questionId !== questionId);
    render();
  });

  es.addEventListener('status', (event) => {
    const data = JSON.parse(event.data);
    state.chat.running = Boolean(data.running);
    // 一轮结束时把还没定稿的文本/思考收进时间线，而不是丢掉
    if (!data.running) {
      commitLive();
      commitReasoning();
    }
    renderMain();
    if (!data.running) {
      loadSessions();
      if (sessionMode() === 'long-horizon') void loadChatTask();
    }
  });
}

async function send() {
  const textarea = document.querySelector('.composer textarea');
  const text = (textarea?.value || '').trim();
  if (!text) return;
  // 还没有会话时，第一条消息顺手开一个新对话（艺术字页也能直接输入）
  if (!state.sessionId) await newSession();
  if (!state.sessionId) return;
  const editor = document.querySelector('.composer textarea');
  if (editor) editor.value = '';
  state.chat.nodes.push({ kind: 'message', role: 'user', content: text });
  renderMain();
  await api(`/api/sessions/${state.sessionId}/message`, { method: 'POST', body: { text } });
  loadSessions();
}

async function decide(callId, allow) {
  // 先摘掉这一张卡：按钮点过一次就不该还能点第二次；下一张会立刻顶上
  state.chat.approvals = state.chat.approvals.filter((item) => item.callId !== callId);
  render();
  try {
    await api(`/api/sessions/${state.sessionId}/approval/${callId}`, {
      method: 'POST', body: { decision: allow ? 'allow' : 'deny' },
    });
  } catch (error) {
    // 409（已超时/已在别的标签页决定过）是正常竞态，不该静默失败
    toast(error.message, true);
  }
}

/* ---------------------------------- 运行 ---------------------------------- */

const emptyLedger = () => ({ inputTokens: 0, outputTokens: 0, steps: 0, retries: 0 });

async function loadRuns() {
  const data = await api('/api/runs');
  state.runs = data.runs;
  if (!state.runId && state.runs[0]) state.runId = state.runs[0].id;
}

function selectRun(id) {
  if (state.runId === id) return;
  closeRunStream(null);
  state.runId = id;
  state.run = null;
  state.runClosedId = null;
  render();
}

function runTone(status) {
  return status === 'completed' ? 'ok' : status === 'failed' ? 'err' : 'run';
}

function isFinalStatus(status) {
  return status === 'completed' || status === 'failed';
}

function pendingNode(node) {
  return { nodeId: node.id, title: node.title, profile: node.profile, status: 'pending', acceptance: [], ledger: emptyLedger() };
}

function runFromList(run) {
  return {
    id: run.id,
    brief: run.brief,
    status: run.status,
    error: run.error,
    graph: null,
    nodes: run.nodes || [],
    ledger: run.ledger || emptyLedger(),
  };
}

function syncRunStream(run) {
  if (!run) return;
  if (state.runStreamId === run.id) return;
  // 已经跑完并且已经断开过的运行不再重连：历史运行服务端发完快照就 end，
  // EventSource 会自动重连，不挡住就是死循环
  if (state.runClosedId === run.id) return;
  openRunStream(run);
}

function closeRunStream(closedId) {
  if (state.runStream) state.runStream.close();
  state.runStream = null;
  state.runStreamId = null;
  if (closedId) state.runClosedId = closedId;
}

function openRunStream(run) {
  closeRunStream(null);
  state.run = runFromList(run);
  state.runStreamId = run.id;
  const es = new EventSource(withToken(`/api/runs/${run.id}/stream`));
  state.runStream = es;

  es.addEventListener('snapshot', (event) => {
    const data = JSON.parse(event.data);
    const graph = data.graph && Array.isArray(data.graph.nodes) && data.graph.nodes.length ? data.graph : null;
    state.run = {
      ...state.run,
      id: data.id,
      status: data.status,
      graph,
      brief: data.run?.brief ?? graph?.brief ?? state.run?.brief,
      nodes: data.run?.nodes ?? (graph ? graph.nodes.map(pendingNode) : state.run?.nodes ?? []),
      ledger: data.run?.ledger ?? state.run?.ledger ?? emptyLedger(),
      error: data.error ?? data.run?.error,
    };
    // 中途连上（或刷新）：把快照里已经发生的事件重放一遍，否则节点会一直显示 pending
    if (!data.run) {
      for (const event of data.events || []) applyRunEvent(event);
    }
    renderMain();
    if (isFinalStatus(data.status)) closeRunStream(run.id);
  });

  es.addEventListener('run-event', (event) => {
    applyRunEvent(JSON.parse(event.data));
    renderMain();
  });

  es.addEventListener('run-done', (event) => {
    const finished = JSON.parse(event.data);
    state.run = {
      ...(state.run || {}),
      id: finished.id,
      status: finished.status,
      brief: finished.brief,
      nodes: finished.nodes || [],
      ledger: finished.ledger || emptyLedger(),
    };
    renderMain();
    closeRunStream(run.id);
    void loadRuns().then(renderSidebar);
  });

  es.addEventListener('run-error', (event) => {
    state.run = { ...(state.run || {}), status: 'failed', error: JSON.parse(event.data).message };
    renderMain();
    closeRunStream(run.id);
  });
}

/** 增量更新：事件流只带变化，节点卡片要能"边跑边亮" */
function applyRunEvent(event) {
  const run = state.run;
  if (!run) return;
  const node = (run.nodes || []).find((item) => item.nodeId === event.nodeId);
  switch (event.type) {
    case 'run-start':
      run.status = 'running';
      break;
    case 'node-start':
      if (node) {
        node.status = 'running';
        node.live = '';
      }
      break;
    case 'node-text':
      if (node) node.live = (node.live || '') + event.delta;
      break;
    case 'node-tool':
      if (node) node.tools = [...(node.tools || []), event.name];
      break;
    case 'acceptance':
      if (node) node.acceptance = [{ passed: event.passed, summary: event.summary }];
      break;
    case 'retry':
      if (node) node.ledger = { ...(node.ledger || emptyLedger()), retries: event.attempt };
      break;
    case 'node-end':
      if (node) {
        node.status = event.status;
        node.ledger = event.ledger;
      }
      break;
    case 'run-end':
      run.status = event.status;
      run.ledger = event.ledger;
      break;
    default:
      break;
  }
}

async function loadPlugins() {
  try {
    const [data, commandData] = await Promise.all([
      api('/api/plugins'),
      api('/api/commands').catch(() => ({ commands: [] })),
    ]);
    state.plugins = data.plugins || [];
    state.pluginRoot = data.root || '';
    state.commands = commandData.commands || [];
  } catch {
    state.plugins = [];
    state.commands = [];
  }
  render();
}

async function reloadPlugin(plugin) {
  try {
    const data = await api('/api/plugins/reload', {
      method: 'POST',
      body: { id: plugin.id },
    });
    const result = (data.results || [])[0];
    if (result && result.state === 'loaded') toast(`${plugin.title || plugin.id} 已热重载`);
    else toast(`${plugin.title || plugin.id} 重载失败：${result?.error || '未知错误'}`, true);
    await loadPlugins();
  } catch (error) {
    toast(error && error.message ? error.message : String(error), true);
  }
}

async function runPluginCommand(command) {
  const raw = typeof window.prompt === 'function' ? window.prompt(`/${command.id} 参数（空格分隔，可留空）`, '') : '';
  if (raw === null || raw === undefined) return;
  try {
    await api(`/api/commands/${encodeURIComponent(command.id)}/run`, {
      method: 'POST',
      body: { args: String(raw).trim() ? String(raw).trim().split(/\s+/) : [] },
    });
    toast(`/${command.id} 已执行`);
  } catch (error) {
    toast(error && error.message ? error.message : String(error), true);
  }
}

async function editPluginConfig(plugin) {
  const draft = JSON.stringify(plugin.config || {}, null, 2);
  const raw = typeof window.prompt === 'function' ? window.prompt(`编辑 ${plugin.id} 的配置（JSON，按 schema 校验）`, draft) : null;
  if (raw === null || raw === undefined) return;
  let config;
  try {
    config = JSON.parse(raw);
  } catch (error) {
    toast(`JSON 不合法：${error.message}`, true);
    return;
  }
  try {
    await api(`/api/plugins/${encodeURIComponent(plugin.id)}/config`, { method: 'PUT', body: { config } });
    toast(`${plugin.title || plugin.id} 配置已保存并热重载`);
    await loadPlugins();
  } catch (error) {
    toast(error && error.message ? error.message : String(error), true);
  }
}

async function togglePlugin(plugin) {
  if (plugin.required) {
    toast('基础插件不能禁用', true);
    return;
  }
  try {
    const data = await api(`/api/plugins/${encodeURIComponent(plugin.id)}`, {
      method: 'POST',
      body: { enabled: !plugin.enabled },
    });
    plugin.enabled = Boolean(data.enabled);
    state.pluginsRestartRequired = true;
    render();
    toast(`${plugin.title || plugin.id} 已${plugin.enabled ? '启用' : '禁用'}，重启服务后生效`);
  } catch (error) {
    toast(error && error.message ? error.message : String(error), true);
  }
}

async function uninstallPlugin(plugin) {
  if (plugin.required || plugin.builtin) {
    toast('内置/基础插件不能卸载', true);
    return;
  }
  const confirmed = typeof window.confirm === 'function'
    ? window.confirm(`卸载 ${plugin.title || plugin.id}？会删除工作区插件目录与清单条目。`)
    : true;
  if (!confirmed) return;
  try {
    await api(`/api/plugins/${encodeURIComponent(plugin.id)}/uninstall`, { method: 'POST', body: {} });
    toast('已卸载，重启服务后生效');
    await loadPlugins();
    if (state.view === 'plugins') renderMain();
  } catch (error) {
    toast(error && error.message ? error.message : String(error), true);
  }
}

async function restartService() {
  if (DESKTOP && typeof window.adm?.restart === 'function') {
    await window.adm.restart();
    return;
  }
  toast('浏览器里请手动重启服务；桌面端才有重启按钮', true);
}

async function openPluginEditor(plugin) {
  try {
    const data = await api(`/api/plugins/${encodeURIComponent(plugin.id)}/entry`);
    const content = el('textarea', { class: 'question-input plugin-code' }, data.content || '');
    const body = el('div', { class: 'plugin-creator' },
      adv(el('div', { class: 'hint-line' }, `入口：${data.entry}；保存后重启服务生效。`)),
      content,
      el('div', { class: 'form-row' },
        el('button', { class: 'send-btn', type: 'button', onclick: async () => {
          try {
            await api(`/api/plugins/${encodeURIComponent(plugin.id)}/entry`, {
              method: 'PUT',
              body: { content: content.value },
            });
            closeRight();
            toast(`${plugin.id} 入口已保存；重启后生效`);
            await loadPlugins();
          } catch (error) {
            toast(error && error.message ? error.message : String(error), true);
          }
        } }, '保存入口')));
    openRight(`编辑插件 · ${plugin.title || plugin.id}`, body);
  } catch (error) {
    toast(error && error.message ? error.message : String(error), true);
  }
}

function openPluginCreator() {
  const id = el('input', { class: 'question-input', placeholder: 'my-plugin' });
  const title = el('input', { class: 'question-input', placeholder: '我的插件' });
  const description = el('textarea', { class: 'question-input', placeholder: '这个插件做什么' });
  const kind = el('select', { class: 'question-input' },
    el('option', { value: 'service' }, 'service（注册一个服务）'),
    el('option', { value: 'tool' }, 'tool（注册一个工具）'),
    el('option', { value: 'mode' }, 'mode（注册一个工作模式）'));
  const body = el('div', { class: 'plugin-creator' },
    el('div', { class: 'hint-line' }, '会创建插件目录与清单条目；重启后生效。'),
    el('div', { class: 'form-row' }, id),
    el('div', { class: 'form-row' }, title),
    el('div', { class: 'form-row' }, kind),
    el('div', { class: 'form-row' }, description),
    el('div', { class: 'form-row' },
      el('button', { class: 'send-btn', type: 'button', onclick: async () => {
        try {
          const data = await api('/api/plugins/create', {
            method: 'POST',
            body: { id: id.value.trim(), title: title.value.trim(), description: description.value.trim(), kind: kind.value },
          });
          closeRight();
          toast(`插件 ${data.id} 已创建；重启后加载`);
          await loadPlugins();
        } catch (error) {
          toast(error && error.message ? error.message : String(error), true);
        }
      } }, '创建插件')));
  openRight('创建插件', body);
}

function renderPlugins() {
  const wrap = el('div', { class: 'panel' });
  const inner = el('div', { class: 'panel-inner settings-inner' });
  wrap.append(inner);
  const byId = new Map(state.plugins.map((plugin) => [plugin.id, plugin]));

  inner.append(el('div', { class: 'settings-hero' },
    el('h1', {}, t('plugins.title', '插件')),
    el('p', {}, '管理系统插件：启用/禁用后重启服务生效。'),
    el('div', { class: 'settings-kv' },
      adv(el('span', {}, `内置清单：${state.pluginRoot || '—'}`)),
      el('button', { class: 'send-btn', type: 'button', onclick: openPluginCreator }, '＋ 创建插件'),
      state.pluginsRestartRequired
        ? el('span', { class: 'badge', 'data-tone': 'warn' }, '有改动，需重启')
        : adv(el('span', { class: 'hint-line' }, '当前配置已加载')))));

  if (state.pluginsRestartRequired) {
    inner.append(el('div', { class: 'plugin-restart' },
      el('span', {}, '插件改动已写入工作区，重启后才能生效。'),
      el('button', { class: 'send-btn', type: 'button', onclick: restartService }, '重启服务')));
  }

  const groups = [
    { id: 'base', title: '基础', filter: (plugin) => !plugin.id.startsWith('mode-') },
    { id: 'modes', title: '工作模式', filter: (plugin) => plugin.id.startsWith('mode-') },
  ];
  for (const group of groups) {
    const items = state.plugins.filter(group.filter);
    if (items.length === 0) continue;
    inner.append(el('section', { class: 'settings-group' },
      el('div', { class: 'settings-head' }, el('h2', {}, group.title), el('span', {}, `${items.length} 个`)),
      el('div', { class: 'plugin-list' }, ...items.map((plugin) => {
        const missing = (plugin.requires || []).filter((id) => byId.get(id)?.enabled === false);
        return el('div', { class: 'plugin-row', 'data-on': plugin.enabled ? '1' : '0' },
          el('div', { class: 'plugin-main' },
            el('div', { class: 'plugin-title' },
              el('span', {}, plugin.title || plugin.id),
              el('span', { class: 'chip' }, plugin.id),
              adv(plugin.builtin ? el('span', { class: 'chip' }, '内置') : el('span', { class: 'chip' }, '工作区')),
              plugin.required ? el('span', { class: 'chip', 'data-tone': 'accent' }, '基础') : null,
              adv(plugin.overridden ? el('span', { class: 'chip' }, '已覆盖') : null),
              adv(plugin.state === 'failed' ? el('span', { class: 'chip', 'data-tone': 'warn' }, '加载失败') : null),
              adv(plugin.state === 'loaded' ? el('span', { class: 'chip' }, '已加载') : null),
              !plugin.builtin ? el('button', { class: 'ghost-btn', type: 'button', onclick: () => openPluginEditor(plugin) }, '编辑') : null,
              !plugin.builtin && !plugin.required ? el('button', { class: 'ghost-btn', type: 'button', onclick: () => uninstallPlugin(plugin) }, t('plugins.uninstall', '卸载')) : null,
              plugin.state === 'loaded' ? el('button', { class: 'ghost-btn', type: 'button', onclick: () => reloadPlugin(plugin) }, t('plugins.reload', '热重载')) : null,
              plugin.configSchema ? el('button', { class: 'ghost-btn', type: 'button', onclick: () => editPluginConfig(plugin) }, t('plugins.config', '配置')) : null),
            el('div', { class: 'hint-line' }, plugin.description || ''),
            plugin.error ? el('div', { class: 'hint-line', 'data-tone': 'warn' }, `错误：${plugin.error}`) : null,
            adv(plugin.entry ? el('div', { class: 'hint-line plugin-entry' }, `入口：${plugin.entry}`) : null),
            (plugin.requires || []).length > 0
              ? el('div', { class: 'plugin-requires' }, '依赖：', ...plugin.requires.map((id) => el('span', { class: 'chip' }, id)))
              : null,
            missing.length > 0
              ? el('div', { class: 'hint-line', 'data-tone': 'warn' }, `依赖未启用：${missing.join('、')}`)
              : null),
          el('button', {
            class: 'plugin-switch',
            type: 'button',
            'data-on': plugin.enabled ? '1' : '0',
            'data-locked': plugin.required ? '1' : '0',
            disabled: plugin.required ? 'disabled' : null,
            title: plugin.required ? '基础插件，不能禁用' : (plugin.enabled ? '点击禁用' : '点击启用'),
            onclick: plugin.required ? null : () => togglePlugin(plugin),
          },
            el('span', { class: 'knob' }),
            el('span', {}, plugin.required ? '基础' : (plugin.enabled ? '已启用' : '已禁用'))));
      }))));
  }

  if (state.commands.length > 0) {
    inner.append(el('section', { class: 'settings-group' },
      el('div', { class: 'settings-head' }, el('h2', {}, t('plugins.commands', '插件命令')), el('span', {}, `${state.commands.length} 个`)),
      el('div', { class: 'plugin-list' }, ...state.commands.map((command) => {
        return el('div', { class: 'plugin-row' },
          el('div', { class: 'plugin-main' },
            el('div', { class: 'plugin-title' }, el('span', {}, `/${command.id}`)),
            el('div', { class: 'hint-line' }, command.description || '插件注册的命令')),
          el('button', { class: 'ghost-btn', type: 'button', onclick: () => runPluginCommand(command) }, t('plugins.run', '运行')));
      }))));
  }

  return wrap;
}

function renderRuns() {
  const wrap = el('div', { class: 'panel' });
  const inner = el('div', { class: 'panel-inner' });
  wrap.append(inner);

  const listed = state.runs.find((item) => item.id === state.runId);
  const run = state.run && state.run.id === state.runId ? state.run : listed ? runFromList(listed) : null;
  if (!run) {
    inner.append(el('div', { class: 'empty' }, '还没有运行记录。去任务图点「运行」。'));
    return wrap;
  }
  if (listed) syncRunStream(listed);

  inner.append(el('div', { class: 'card' },
    el('div', { class: 'card-head' }, el('h2', {}, run.brief || '（无 brief）'), el('span', { class: 'spacer' }),
      run.status === 'running' ? el('span', { class: 'chip', 'data-tone': 'accent' }, '实时') : null,
      el('span', { class: 'badge ' + runTone(run.status) }, run.status)),
    el('div', { class: 'card-body' },
      el('div', { class: 'form-row' },
        statCard('输入 token', fmt(run.ledger.inputTokens)),
        statCard('输出 token', fmt(run.ledger.outputTokens)),
        statCard('步数', String(run.ledger.steps)),
        statCard('重试', String(run.ledger.retries))),
      run.error ? el('div', { class: 'hint-line', style: 'text-align:left;color:var(--mh-err)' }, run.error) : null)));

  for (const node of run.nodes || []) {
    const ledger = node.ledger || emptyLedger();
    inner.append(el('div', { class: 'card' },
      el('div', { class: 'card-head' },
        el('h2', {}, `${node.nodeId} · ${node.title || ''}`),
        el('span', { class: 'badge' }, node.profile || ''),
        el('span', { class: 'spacer' }),
        el('span', { class: 'badge ' + statusClass(node.status) }, node.status)),
      el('div', { class: 'card-body' },
        el('div', { class: 'node-meta' }, `in ${fmt(ledger.inputTokens)} / out ${fmt(ledger.outputTokens)} · steps ${ledger.steps} · retries ${ledger.retries}`),
        node.error ? el('div', { class: 'hint-line', style: 'text-align:left;color:var(--mh-err)' }, node.error) : null,
        node.live ? el('pre', { class: 'node-live' }, node.live) : null,
        (node.tools || []).length ? el('div', { class: 'node-meta' }, `工具：${node.tools.join(' · ')}`) : null,
        ...(node.acceptance || []).map((item) =>
          el('pre', { class: 'mono', style: 'margin:0;max-height:160px;overflow:auto' }, `${item.passed ? '✓' : '✗'} ${item.summary}`)),
        node.artifact
          ? el('button', { class: 'ghost-btn', onclick: () => openRight(`产物 · ${node.nodeId}`, el('pre', { class: 'mono' }, node.artifact)) }, `查看产物（${node.artifact.length} 字）`)
          : null)));
  }
  return wrap;
}

function statCard(label, value) {
  return el('div', { class: 'field' }, el('label', {}, label), el('div', { style: 'font:600 16px var(--mh-mono)' }, value));
}

function statusClass(status) {
  return status === 'passed' ? 'ok' : status === 'failed' ? 'err' : status === 'running' ? 'run' : status === 'blocked' ? 'warn' : '';
}

async function startBaseline(runId) {
  try {
    const { baselineId } = await api(`/api/runs/${runId}/baseline`, { method: 'POST' });
    toast(`已启动基线 ${baselineId}`);
    await loadRuns();
    closeRunStream(null);
    state.runId = baselineId;
    state.run = null;
    state.runClosedId = null;
    render();
  } catch (error) {
    toast(error.message, true);
  }
}

/* ---------------------------------- 任务图 ---------------------------------- */

async function loadGraphs() {
  const data = await api('/api/graphs');
  state.graphs = data.graphs;
}

async function loadGraph(path) {
  const data = await api(`/api/graphs?path=${encodeURIComponent(path)}`);
  state.graphPath = data.path;
  state.graph = data.graph;
  state.graphNodeId = null;
  state.graphLinkFrom = null;
  go('graph');
}

/* ------------------------------ 任务图：角色工作流画布 ------------------------------ */

/** 画布几何：卡片绝对定位，连线用 div 旋转；不依赖 DOM 测量，测试里也能算出同样的布局 */
const WF = { cardW: 236, cardH: 140, gapX: 84, gapY: 22, pad: 20 };

const RUN_TONES = {
  passed: 'ok', completed: 'ok', failed: 'err', blocked: 'warn',
  running: 'run', pending: '', unverified: 'warn',
};
const runStatusTone = (status) => RUN_TONES[status] || '';

function runForGraph(graph) {
  if (!graph || !graph.id) return null;
  return state.runs.find((run) => run.graphId === graph.id) || null;
}

function nodeRunOf(run, nodeId) {
  return run ? (run.nodes || []).find((node) => node.nodeId === nodeId) || null : null;
}

function firstLine(text) {
  const line = String(text || '').split('\n').map((item) => item.trim()).find(Boolean) || '';
  return line.length > 44 ? `${line.slice(0, 44)}…` : line;
}

/** 依赖深度：最长路径分层，保证每条边的源都在目标左边 */
function graphLayout(graph) {
  const level = new Map(graph.nodes.map((node) => [node.id, 0]));
  for (let round = 0; round < graph.nodes.length; round++) {
    let changed = false;
    for (const node of graph.nodes) {
      for (const dep of node.dependsOn || []) {
        if (!level.has(dep)) continue;
        const next = Math.max(level.get(node.id), level.get(dep) + 1);
        if (next !== level.get(node.id)) {
          level.set(node.id, next);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  const columns = new Map();
  for (const node of graph.nodes) {
    const depth = level.get(node.id) || 0;
    if (!columns.has(depth)) columns.set(depth, []);
    columns.get(depth).push(node);
  }

  const positions = new Map();
  let maxRows = 1;
  for (const [depth, nodes] of columns) {
    maxRows = Math.max(maxRows, nodes.length);
    nodes.forEach((node, index) => {
      positions.set(node.id, {
        x: WF.pad + depth * (WF.cardW + WF.gapX),
        y: WF.pad + index * (WF.cardH + WF.gapY),
      });
    });
  }

  const maxDepth = Math.max(0, ...level.values());
  const rows = Math.max(1, maxRows);
  const width = WF.pad * 2 + (maxDepth + 1) * WF.cardW + maxDepth * WF.gapX;
  const height = WF.pad * 2 + rows * WF.cardH + (rows - 1) * WF.gapY;

  const edges = [];
  for (const node of graph.nodes) {
    for (const dep of node.dependsOn || []) {
      if (positions.has(dep)) edges.push({ from: dep, to: node.id });
    }
  }
  return { positions, edges, width, height, level };
}

/** 从 start 沿 dependsOn 能否走到 needle：加边前用它挡环 */
function dependsOnPath(graph, startId, needle, seen = new Set()) {
  if (startId === needle) return true;
  if (seen.has(startId)) return false;
  seen.add(startId);
  const node = graph.nodes.find((item) => item.id === startId);
  if (!node) return false;
  return (node.dependsOn || []).some((dep) => dependsOnPath(graph, dep, needle, seen));
}

function connectGraphNodes(fromId, toId) {
  const graph = state.graph;
  if (!graph) return;
  if (fromId === toId) return toast('不能把角色连到自己', true);
  const target = graph.nodes.find((node) => node.id === toId);
  if (!target) return;
  if ((target.dependsOn || []).includes(fromId)) {
    state.graphLinkFrom = null;
    render();
    return toast('这条连线已经存在');
  }
  if (dependsOnPath(graph, fromId, toId)) {
    return toast('会形成环：这条线被拒绝', true);
  }
  target.dependsOn = [...(target.dependsOn || []), fromId];
  state.graphLinkFrom = null;
  render();
  toast(`已连接 ${fromId} → ${toId}`);
}

function workflowEdge(edge, layout, run) {
  const from = layout.positions.get(edge.from);
  const to = layout.positions.get(edge.to);
  const x1 = from.x + WF.cardW;
  const y1 = from.y + WF.cardH / 2;
  const x2 = to.x;
  const y2 = to.y + WF.cardH / 2;
  const length = Math.hypot(x2 - x1, y2 - y1);
  const angle = (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
  const artifact = nodeRunOf(run, edge.from)?.artifact;
  const label = artifact ? `产物 ${fmt(String(artifact).length)}` : '产物交接';
  const tone = runStatusTone(nodeRunOf(run, edge.from)?.status);
  return el('div', { class: 'wf-edge-group' },
    el('div', {
      class: 'wf-edge',
      'data-tone': tone || null,
      style: `left:${x1}px;top:${y1}px;width:${length}px;transform:rotate(${angle}deg)`,
    }),
    el('div', {
      class: 'wf-edge-label',
      'data-tone': tone || null,
      style: `left:${(x1 + x2) / 2}px;top:${(y1 + y2) / 2}px`,
      title: artifact ? String(artifact).slice(0, 240) : '运行后显示中间产物',
    }, label));
}

function workflowNodeCard(node, layout, graph, run) {
  const position = layout.positions.get(node.id);
  const nodeRun = nodeRunOf(run, node.id);
  const selected = state.graphNodeId === node.id;
  const artifact = nodeRun?.artifact;
  const roleName = node.role?.name || node.profile;
  const mcpCount = node.mcpTools?.length ?? node.role?.mcpTools?.length ?? 0;
  const stop = (event) => event?.stopPropagation?.();
  return el('div', {
    class: 'wf-node',
    'data-selected': selected ? '1' : '0',
    'data-status': nodeRun?.status || 'idle',
    style: `left:${position.x}px;top:${position.y}px`,
    onclick: (event) => {
      stop(event);
      if (state.graphLinkFrom) return connectGraphNodes(state.graphLinkFrom, node.id);
      state.graphNodeId = node.id;
      openNodeHarness(node, graph, run);
      render();
    },
  },
    el('div', { class: 'wf-node-head' },
      el('span', { class: 'id' }, node.id),
      el('span', { class: 'badge', 'data-tone': runStatusTone(nodeRun?.status) }, nodeRun?.status || '未运行')),
    el('div', { class: 'wf-node-title' }, node.title || node.id),
    el('div', { class: 'wf-node-meta' },
      el('span', { class: 'badge', title: node.profile }, roleName),
      el('span', { class: 'hint-line' },
        `${(node.dependsOn || []).length} 上游 · 验收 ${node.acceptance?.length || 0}${mcpCount ? ` · MCP ${mcpCount}` : ''}`)),
    el('div', { class: 'wf-node-flow' },
      el('span', { class: 'in' }, `入 ${nodeRun?.ledger ? fmt(nodeRun.ledger.inputTokens) : '—'}`),
      el('span', { class: 'arrow' }, '→'),
      el('span', { class: 'out' }, artifact ? `产物 ${fmt(String(artifact).length)}` : '无产物')),
    el('div', { class: 'wf-node-artifact' }, artifact ? firstLine(artifact) : '运行后显示中间数据'),
    el('div', { class: 'wf-node-actions' },
      el('button', {
        class: 'ghost-btn', type: 'button',
        onclick: (event) => {
          stop(event);
          state.graphLinkFrom = node.id;
          render();
          toast(`从 ${node.id} 出发：再点一个下游角色`);
        },
      }, '＋ 连线'),
      el('button', {
        class: 'ghost-btn', type: 'button',
        onclick: (event) => {
          stop(event);
          state.graphNodeId = node.id;
          openNodeHarness(node, graph, run);
          render();
        },
      }, '配置')));
}

function graphSummary(graph, run) {
  const mcpCount = graph.nodes.reduce((sum, node) => sum + (node.mcpTools?.length ?? node.role?.mcpTools?.length ?? 0), 0);
  const status = run?.status || '未运行';
  const tone = run?.status === 'completed' ? 'ok' : run?.status === 'failed' ? 'err' : run?.status === 'running' ? 'run' : null;
  return el('div', { class: 'graph-summary' },
    el('div', { class: 'graph-stat' }, el('span', { class: 'n' }, String(graph.nodes.length)), el('span', {}, '角色')),
    el('div', { class: 'graph-stat' }, el('span', { class: 'n' }, String(mcpCount)), el('span', {}, 'MCP 工具')),
    el('div', { class: 'graph-stat' }, el('span', { class: 'n' }, run?.ledger ? fmt(run.ledger.inputTokens) : '—'), el('span', {}, '输入 token')),
    el('span', { class: 'spacer' }),
    el('span', { class: 'badge', 'data-tone': tone }, status));
}

function workflowCanvas(graph, run) {
  const layout = graphLayout(graph);
  const canvas = el('div', { class: 'wf-canvas', style: `width:${layout.width}px;height:${layout.height}px` });
  for (const edge of layout.edges) canvas.append(workflowEdge(edge, layout, run));
  for (const node of graph.nodes) canvas.append(workflowNodeCard(node, layout, graph, run));
  return el('div', { class: 'wf-wrap' },
    el('div', { class: 'wf-toolbar' },
      el('span', { class: 'wf-facts' }, `${graph.nodes.length} 个角色 · ${layout.edges.length} 条数据流`),
      run ? el('span', { class: 'badge', 'data-tone': runStatusTone(run.status) }, `最近运行 ${run.status}`) : el('span', { class: 'hint-line' }, '还没有运行记录'),
      el('span', { class: 'spacer' }),
      state.graphLinkFrom
        ? el('span', { class: 'wf-link-hint' }, `连线中：${state.graphLinkFrom} → 点一个下游角色`)
        : el('span', { class: 'hint-line' }, '点角色配置 harness；点「＋连线」再点下游角色建立数据流'),
      state.graphLinkFrom
        ? el('button', { class: 'ghost-btn', onclick: () => { state.graphLinkFrom = null; render(); } }, '取消连线')
        : null,
      el('button', {
        class: 'ghost-btn',
        onclick: async () => {
          try { await loadRuns(); } catch { /* 忽略 */ }
          render();
        },
      }, '刷新数据')),
    el('div', { class: 'wf-scroll' }, canvas));
}

function kv(label, value) {
  return el('div', { class: 'kv' }, el('span', { class: 'k' }, label), el('span', { class: 'v' }, value));
}

function nodePanelSection(title, ...children) {
  return el('section', { class: 'panel-block' }, el('h3', {}, title), ...children);
}

/** 节点级 MCP 工具：不勾 = 按任务自动匹配；一旦勾选/清空就变成显式选择 */
function mcpSelection(node, refresh) {
  if (state.mcpTools.length === 0) {
    return el('div', { class: 'empty' }, '未连接 MCP 服务。配置后重启，这里会出现可启用的工具卡片。');
  }
  const selected = node.mcpTools;
  const isAuto = selected === undefined;
  return el('div', { class: 'mcp-list' },
    el('div', { class: 'form-row' },
      el('span', { class: 'hint-line' }, isAuto
        ? '自动：按节点指令匹配 MCP 工具'
        : `显式：${selected.length} 个工具${selected.length === 0 ? '（不使用 MCP）' : ''}`),
      el('button', {
        class: 'ghost-btn', type: 'button',
        onclick: () => { delete node.mcpTools; refresh(); },
      }, '恢复自动匹配')),
    ...state.mcpTools.map((info) => el('label', { class: 'mcp-card' },
      el('input', {
        type: 'checkbox',
        checked: (selected ?? []).includes(info.name) ? '1' : null,
        onchange: () => {
          const next = new Set(node.mcpTools ?? []);
          if (next.has(info.name)) next.delete(info.name);
          else next.add(info.name);
          node.mcpTools = [...next];
          refresh();
        },
      }),
      el('div', { class: 'mcp-meta' },
        el('div', { class: 'mcp-name' }, info.name, el('span', { class: 'chip' }, info.server)),
        el('div', { class: 'hint-line' }, info.description || '')))));
}

function roleDraftFor(node, base) {  const spec = node.role;
  return {
    name: spec?.name ?? base?.name ?? node.profile,
    backend: spec?.backend ?? 'llm',
    tools: { include: [...(spec?.tools ?? base?.tools.include ?? ['read'])] },
    scope: {
      read: [...(spec?.scope.read ?? base?.scope.read ?? ['**'])],
      write: [...(spec?.scope.write ?? base?.scope.write ?? [])],
      deny: [...(spec?.scope.deny ?? base?.scope.deny ?? [])],
    },
    model: {
      provider: spec?.model?.provider ?? base?.model.provider ?? '',
      model: spec?.model?.model ?? base?.model.model ?? '',
    },
    sandbox: spec?.sandbox ?? base?.sandbox ?? 'workspace-write',
    notes: spec?.notes ?? base?.notes ?? '',
  };
}

function roleFromDraft(draft) {
  return {
    name: draft.name,
    backend: draft.backend && draft.backend !== 'llm' ? draft.backend : undefined,
    tools: [...draft.tools.include],
    scope: {
      read: [...draft.scope.read],
      write: [...draft.scope.write],
      deny: draft.scope.deny?.length ? [...draft.scope.deny] : undefined,
    },
    model: draft.model.provider || draft.model.model
      ? { provider: draft.model.provider || undefined, model: draft.model.model || undefined }
      : undefined,
    sandbox: draft.sandbox,
    notes: draft.notes,
  };
}

/** 点一个角色：右栏同时配"节点"与"它的 harness"，数据流转也在同一处看 */
function openNodeHarness(node, graph, run) {
  // 节点没写内联 role 时，继承当前模式 agent 的默认 harness（与执行器一致）
  const baseRole = state.agents['long-horizon'] || state.agents[state.agentMode] || null;
  const draft = roleDraftFor(node, baseRole);
  const nodeRun = nodeRunOf(run, node.id);
  const refresh = () => {
    openNodeHarness(node, graph, run);
    render();
  };
  const applyRole = () => {
    node.role = roleFromDraft(draft);
    refresh();
  };
  const body = el('div', { class: 'node-panel' });

  body.append(nodePanelSection(`角色 ${node.id}`,
    el('div', { class: 'form-row' },
      el('button', {
        class: 'ghost-btn', type: 'button',
        onclick: () => {
          state.graphLinkFrom = node.id;
          closeRight();
          render();
          toast(`从 ${node.id} 出发：再点一个下游角色`);
        },
      }, '＋ 连接下游'),
      el('button', {
        class: 'ghost-btn', type: 'button',
        onclick: () => {
          graph.nodes = graph.nodes.filter((item) => item !== node);
          state.graphNodeId = null;
          closeRight();
          render();
        },
      }, '删除节点')),
    field('标题', inputOf(node.title, (value) => { node.title = value; render(); })),
    field('执行后端', selectOf(['llm', ...state.agentBackends.map((item) => item.id)], draft.backend || 'llm', (value) => {
      draft.backend = value;
      applyRole();
    })),
    field('这一步做什么', textareaOf(node.instruction || '', (value) => { node.instruction = value; })),
    el('div', { class: 'dep-list' },
      el('div', { class: 'dep-label' }, '上游依赖（数据从这里流进来）'),
      ...graph.nodes.filter((item) => item.id !== node.id).map((other) => {
        const box = el('input', { type: 'checkbox', checked: (node.dependsOn || []).includes(other.id) ? '1' : null });
        box.addEventListener('change', () => {
          const set = new Set(node.dependsOn || []);
          if (box.checked) set.add(other.id); else set.delete(other.id);
          node.dependsOn = [...set];
          refresh();
        });
        return el('label', { class: 'dep-item' }, box, ` ${other.id}`);
      }))));

  // 节点级验收：只回灌失败项，所以这里必须看得见
  node.acceptance = node.acceptance || [];
  const acceptanceRows = node.acceptance.map((item, index) => {
    const kind = selectOf(['cmd', 'script', 'manual'], item.kind || 'cmd', (value) => { item.kind = value; refresh(); });
    const value = inputOf(item.kind === 'manual' ? item.note || '' : item.cmd || item.path || '', (next) => {
      if (item.kind === 'cmd') { item.cmd = next; delete item.path; delete item.note; }
      else if (item.kind === 'script') { item.path = next; delete item.cmd; delete item.note; }
      else { item.note = next; delete item.cmd; delete item.path; }
    });
    return formRow(kind, value, el('button', {
      class: 'ghost-btn', type: 'button',
      onclick: () => { node.acceptance.splice(index, 1); refresh(); },
    }, '✕'));
  });
  body.append(nodePanelSection('验收（脚本判定优先）',
    ...acceptanceRows,
    el('button', {
      class: 'ghost-btn', type: 'button',
      onclick: () => { node.acceptance = [...node.acceptance, { kind: 'cmd', cmd: '', expect: { exitCode: 0 } }]; refresh(); },
    }, '+ 验收')));

  // 角色名只是节点的显示名：候选来自图里已有的名字，默认 harness 走模式 agent
  const roleIds = [...new Set([node.profile ?? node.id, ...graph.nodes.map((item) => item.profile).filter(Boolean)])];
  body.append(nodePanelSection('角色 harness',
    el('div', { class: 'node-harness' },
      el('div', { class: 'form-row' },
        field('角色', selectOf(roleIds, node.profile, (value) => {
          node.profile = value;
          delete node.role; // 换角色 = 回到该角色的默认配置
          refresh();
        })),
        el('span', { class: 'hint-line' }, node.role ? '本节点已覆盖默认角色' : '继承默认角色（内建，无需配置）')),
      el('div', { class: 'form-row' },
        field('显示名', inputOf(draft.name, (value) => { draft.name = value; applyRole(); })),
        field('沙箱', selectOf(['read-only', 'workspace-write', 'danger-full-access'], draft.sandbox || 'workspace-write', (value) => {
          draft.sandbox = value;
          applyRole();
        }))),
      el('div', { class: 'form-row' },
        field('provider', inputOf(draft.model.provider, (value) => { draft.model.provider = value; applyRole(); })),
        field('model', inputOf(draft.model.model, (value) => { draft.model.model = value; applyRole(); }))),
      toolPalette(draft, { compact: true, onChange: applyRole }),
      el('div', { class: 'context-grid' },
        field('可读 read', textareaOf(draft.scope.read.join('\n'), (value) => { draft.scope.read = lines(value); applyRole(); })),
        field('可写 write', textareaOf(draft.scope.write.join('\n'), (value) => { draft.scope.write = lines(value); applyRole(); })),
        field('拒绝 deny', textareaOf((draft.scope.deny || []).join('\n'), (value) => {
          draft.scope.deny = lines(value);
          applyRole();
        }))),
      field('角色说明', textareaOf(draft.notes || '', (value) => { draft.notes = value; applyRole(); })),
      el('div', { class: 'form-row' },
        el('button', { class: 'ghost-btn', type: 'button', onclick: () => saveGraph() }, '保存任务'),
        el('button', {
          class: 'ghost-btn', type: 'button',
          onclick: () => { delete node.role; refresh(); },
        }, '恢复默认'),
        el('span', { class: 'hint-line' }, '只改这个节点，不写全局配置')))));

  body.append(nodePanelSection('MCP 工具（按需启用）',
    mcpSelection(node, refresh)));

  body.append(nodePanelSection('中间数据流转',
    el('div', { class: 'flow-facts' },
      kv('状态', nodeRun?.status || '未运行'),
      kv('账本', nodeRun?.ledger ? `in ${fmt(nodeRun.ledger.inputTokens)} / out ${fmt(nodeRun.ledger.outputTokens)} · steps ${nodeRun.ledger.steps}` : '—'),
      kv('验收', node.acceptance.length
        ? `${(nodeRun?.acceptance || []).filter((item) => item.passed).length}/${node.acceptance.length}`
        : '未设')),
    ...(node.dependsOn || []).map((dep) => {
      const upstream = nodeRunOf(run, dep);
      const artifact = upstream?.artifact;
      return el('div', { class: 'flow-block' },
        el('div', { class: 'flow-block-head' },
          el('span', {}, `${dep} → ${node.id}`),
          el('span', { class: 'hint-line' }, artifact ? `${fmt(String(artifact).length)} 字符` : '无产物')),
        el('pre', { class: 'mono flow-pre' }, artifact ? String(artifact).slice(0, 1600) : '运行后显示上游产物'));
    }),
    el('div', { class: 'flow-block' },
      el('div', { class: 'flow-block-head' },
        el('span', {}, `${node.id} → 下游`),
        el('span', { class: 'hint-line' }, nodeRun?.artifact ? `${fmt(String(nodeRun.artifact).length)} 字符` : '无产物')),
      el('pre', { class: 'mono flow-pre' }, nodeRun?.artifact ? String(nodeRun.artifact).slice(0, 2000) : '运行后显示本节点的确认事实'))));

  openRight(`角色 · ${node.id}`, body, { keepScroll: true });
}

function renderGraph() {
  const wrap = el('div', { class: 'panel' });
  const inner = el('div', { class: 'panel-inner' });
  wrap.append(inner);

  const graph = state.graph ?? { id: '', brief: '', nodes: [] };

  inner.append(el('div', { class: 'card' },
    el('div', { class: 'card-head' },
      el('h2', {}, '从目标生成'),
      el('span', { class: 'spacer' }),
      el('span', { class: 'hint-line' }, state.graphPath || '未保存')),
    el('div', { class: 'card-body' },
      el('textarea', { id: 'brief', placeholder: '用一句话描述目标。短句会直接生成单节点（不花计划器调用）。', style: 'min-height:64px' }, graph.brief || ''),
      el('div', { class: 'form-row' },
        el('button', { class: 'ghost-btn', onclick: planGraph }, '生成任务图'),
        el('button', { class: 'ghost-btn', onclick: saveGraph }, '保存'),
        el('button', { class: 'send-btn', onclick: runGraph }, '运行'),
        el('span', { class: 'spacer' }),
        el('span', { class: 'hint-line' }, runForGraph(graph) ? '点角色看数据流转；画布是草稿，改完记得保存' : '运行后角色卡会显示产值与账本')))));

  if (graph.nodes.length === 0) {
    inner.append(el('div', { class: 'empty' }, '还没有角色。写目标点「生成」，或点下面「+ 添加角色」。'));
  } else {
    inner.append(graphSummary(graph, runForGraph(graph)));
    inner.append(workflowCanvas(graph, runForGraph(graph)));
  }

  inner.append(el('div', { class: 'form-row' },
    el('button', {
      class: 'ghost-btn',
      onclick: () => {
        state.graph = state.graph ?? { id: `graph_${Date.now().toString(36)}`, brief: '', nodes: [] };
        let n = state.graph.nodes.length + 1;
        while (state.graph.nodes.some((node) => node.id === `n${n}`)) n++;
        state.graph.nodes.push({
          id: `n${n}`, title: '新角色', profile: `role${n}`,
          instruction: '', dependsOn: [], acceptance: [],
        });
        state.graphNodeId = `n${n}`;
        render();
      },
    }, '+ 添加角色')));

  return wrap;
}

async function planGraph() {
  const brief = document.querySelector('#brief')?.value.trim();
  if (!brief) return toast('先写目标', true);
  try {
    const data = await api('/api/graphs/plan', { method: 'POST', body: { brief } });
    state.graph = data.graph;
    state.graphPath = data.path;
    await loadGraphs();
    render();
    toast(`生成了 ${data.graph.nodes.length} 个节点`);
  } catch (error) { toast(error.message, true); }
}

async function saveGraph() {
  const graph = state.graph;
  if (!graph) return toast('还没有任务图', true);
  try {
    const path = state.graphPath || `.harness/graph_${Date.now().toString(36)}.json`;
    // 会话级任务文件是 TaskRecord 包装，不能当普通任务图写：走 task 接口保住 runId/status
    if (path.startsWith('.harness/tasks/')) {
      const sessionId = state.sessionId || /tasks\/(.+)\.json$/.exec(path)?.[1];
      if (!sessionId) return toast('任务文件缺少会话 id，不能保存', true);
      const data = await api(`/api/sessions/${sessionId}/task`, { method: 'PUT', body: { graph } });
      state.graph = data.task.graph;
      state.graphPath = data.task.path;
      state.chat.task = data.task;
      render();
      toast('任务已保存');
      return;
    }
    const data = await api('/api/graphs', { method: 'PUT', body: { path, graph } });
    state.graphPath = data.path;
    state.graph = data.graph;
    await loadGraphs();
    render();
    toast('已保存 ' + data.path);
  } catch (error) { toast(error.message, true); }
}

async function runGraph() {
  await saveGraph();
  if (!state.graphPath) return;
  // 会话任务由系统 agent 的 task_run 执行（要流进对话与进度），不直接走 /api/runs
  if (state.graphPath.startsWith('.harness/tasks/')) {
    go('chat');
    toast('任务已保存；对系统 agent 说「运行」即可');
    return;
  }
  try {
    await api('/api/runs', { method: 'POST', body: { path: state.graphPath } });
    await loadRuns();
    go('runs');
  } catch (error) { toast(error.message, true); }
}

/* ---------------------------------- 面板 ---------------------------------- */

function card(title, ...body) {
  return el('div', { class: 'card' },
    el('div', { class: 'card-head' }, el('h2', {}, title)),
    el('div', { class: 'card-body' }, ...body));
}

const formRow = (...children) => el('div', { class: 'form-row' }, ...children);

/* ------------------------------ 工具画廊与卡片 ------------------------------ */

const TOOL_GROUPS = [
  { id: 'files', label: '文件', tools: ['read', 'write', 'edit'] },
  { id: 'nav', label: '导航', tools: ['glob', 'grep', 'exports'] },
  { id: 'exec', label: '执行（解释器由沙箱决定）', tools: ['shell'] },
  { id: 'collab', label: '协作', tools: ['todo', 'ptc'] },
];
const SHELL_TOOL_IDS = new Set(['shell']);

function toolEntry(id) {
  return state.catalog.find((tool) => tool.id === id) || { id, name: id, description: '', tokensApprox: 0 };
}

function toolCard(profile, id, selected, options) {
  const meta = toolEntry(id);
  const on = selected.has(id);
  return el('button', {
    class: 'tool-card',
    'data-on': on ? '1' : '0',
    type: 'button',
    title: meta.description || id,
    onclick: () => {
      const set = new Set(profile.tools.include || []);
      if (set.has(id)) {
        set.delete(id);
      } else {
        // 一个 agent 只暴露一个 shell 方言：选 pwsh 就摘掉 shell/bash
        if (SHELL_TOOL_IDS.has(id)) {
          for (const shellId of SHELL_TOOL_IDS) set.delete(shellId);
        }
        set.add(id);
      }
      profile.tools.include = [...set];
      (options && options.onChange ? options.onChange : render)();
    },
  },
    el('span', { class: 'tool-card-glyph' }, toolGlyph(id)),
    el('span', { class: 'tool-card-main' },
      el('span', { class: 'tool-card-name' }, id, el('span', { class: 'tok' }, `${meta.tokensApprox || 0} tok`)),
      el('span', { class: 'tool-card-desc' }, meta.description || '')),
    el('span', { class: 'switch', 'data-on': on ? '1' : '0' }));
}

function toolPalette(profile, options = {}) {
  const selected = new Set(profile.tools.include || []);
  const known = new Set(state.catalog.map((tool) => tool.id));
  const cost = [...selected].reduce((sum, id) => sum + (toolEntry(id).tokensApprox || 0), 0);
  const groups = TOOL_GROUPS
    .map((group) => ({ ...group, items: group.tools.filter((id) => known.has(id)) }))
    .filter((group) => group.items.length > 0);
  // 目录里没有的工具（profile 写了但当前版本不认识）也要显示，否则保存失败却看不出原因
  const extra = [...selected].filter((id) => !known.has(id));

  const root = el('div', { class: `tool-palette${options.compact ? ' compact' : ''}` },
    el('div', { class: 'tool-palette-head' },
      el('span', { class: 'summary' }, `已选 ${selected.size} 个 · ${cost} tok/步`),
      el('span', { class: 'spacer' }),
      el('span', { class: 'hint-line' }, selected.size === 0 ? '至少选一个工具' : '点卡片开关')));
  for (const group of groups) {
    root.append(el('div', { class: 'tool-group' },
      el('div', { class: 'tool-group-label' }, group.label),
      el('div', { class: 'tool-grid' },
        ...group.items.map((id) => toolCard(profile, id, selected, options)))));
  }
  if (extra.length > 0) {
    root.append(el('div', { class: 'tool-group' },
      el('div', { class: 'tool-group-label' }, '未识别'),
      el('div', { class: 'tool-grid' }, ...extra.map((id) => toolCard(profile, id, selected, options)))));
  }
  return root;
}

async function saveAgents() {
  const agent = state.agents[state.agentMode];
  if (!agent) return;
  try {
    const data = await api('/api/agents', {
      method: 'PUT',
      body: { mode: state.agentMode, patch: agent },
    });
    state.agents[state.agentMode] = data.agent;
    state.agentsPath = data.path || state.agentsPath;
    toast(`${state.agentMode} agent 已保存，重启服务后生效`);
  } catch (error) {
    toast(error && error.message ? error.message : String(error), true);
  }
}

function agentScopeText(agent, key) {
  return (agent.scope?.[key] || []).join('\n');
}

function setAgentScope(agent, key, value) {
  agent.scope = { ...(agent.scope || {}), [key]: value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean) };
}

/* ---------------------------------- 记忆卡册 ---------------------------------- */

function cardFaceOf(data, faceId) {
  return (data?.faces || []).find((face) => face.id === faceId) || data?.faces?.[0] || null;
}

function cardBackOf(data, backId) {
  return (data?.backs || []).find((back) => back.id === backId) || data?.backs?.[0] || null;
}

function closeCardReveal() {
  state.cardReveal = null;
  document.querySelector('.card-reveal-backdrop')?.remove();
}

function renderCardReveal() {
  document.querySelector('.card-reveal-backdrop')?.remove();
  if (!state.cardReveal) return;
  const data = state.cards;
  const card = state.cardReveal.card;
  const face = cardFaceOf(data, card.faceId);
  const back = cardBackOf(data, card.backId);
  const flipped = Boolean(state.cardReveal.flipped);
  const flip = el('div', {
    class: `card-flip card-back-${back?.tone || 'red'}`,
    'data-flipped': flipped ? '1' : '0',
    onclick: (event) => {
      event.stopPropagation();
      state.cardReveal.flipped = !state.cardReveal.flipped;
      renderCardReveal();
    },
  },
    el('div', { class: 'card-face' }, face ? el('img', { src: `/assets/cards/${face.file}`, alt: face.title }) : null),
    el('div', { class: 'card-back' }, el('img', { src: '/assets/cards/card_back.png', alt: '卡背' }), el('span', { class: 'card-back-star' }, '★')));

  const overlay = el('div', {
    class: 'card-reveal-backdrop',
    onclick: (event) => { if (event.target === overlay) closeCardReveal(); },
  },
    el('div', { class: 'card-reveal' },
      el('div', { class: 'card-reveal-kicker' }, state.cardReveal.fresh ? '获得一张记忆卡' : '记忆卡册'),
      flip,
      el('div', { class: 'card-reveal-title' }, `${card.title || '记忆卡'} · ${back?.title || '赤星'}`),
      flipped
        ? el('div', { class: 'card-reveal-quote' }, `“${card.quote || face?.quote || ''}”`)
        : el('div', { class: 'card-reveal-hint' }, '点击卡片翻开'),
      el('div', { class: 'card-reveal-actions' },
        el('button', { class: 'ghost-btn', onclick: closeCardReveal }, flipped ? '收进卡册' : '收起'))));
  document.body.append(overlay);
}

function showCardReveal(card, fresh = true) {
  if (!card) return;
  state.cardReveal = { card, flipped: false, fresh };
  renderCardReveal();
}

async function drawEasterCard() {
  try {
    const data = await api('/api/cards/draw', { method: 'POST', body: { source: 'easter' } });
    state.cards = { ...(state.cards || {}), cards: data.cards ?? state.cards?.cards ?? [], total: data.cards?.length ?? state.cards?.total ?? 0 };
    showCardReveal(data.card, true);
    renderMain();
  } catch (error) {
    toast(error && error.message ? error.message : String(error), true);
  }
}

function heroEgg() {
  state.heroClicks += 1;
  if (state.heroClicks >= 8) {
    state.heroClicks = 0;
    void drawEasterCard();
  }
}

function cardCollectionSection() {
  const data = state.cards;
  if (!data) return null;
  const cards = data.cards || [];
  return el('section', { class: 'settings-group card-collection' },
    el('div', { class: 'settings-head' },
      el('h2', {}, `记忆卡册（${cards.length}）`),
      el('span', { class: 'hint-line' }, '学习成功 / 归档有概率掉落；点击卡片翻开寄语')),
    cards.length === 0
      ? el('div', { class: 'empty' }, '还没有卡片：学习成功、归档 Episode，或者在空对话里点八下主视觉。')
      : el('div', { class: 'card-grid' }, ...cards.map((card) => {
          const face = cardFaceOf(data, card.faceId);
          const back = cardBackOf(data, card.backId);
          return el('button', {
            class: `card-thumb card-back-${back?.tone || 'red'}`,
            type: 'button',
            title: `${card.title} · ${card.quote}`,
            onclick: () => showCardReveal(card, false),
          },
            face ? el('img', { src: `/assets/cards/${face.file}`, alt: card.title }) : el('span', {}, '★'),
            el('span', { class: 'card-thumb-title' }, card.title),
            el('span', { class: 'card-thumb-back' }, back?.title || '赤星'));
        })));
}

async function archiveEpisode(episode) {
  try {
    const result = await api(`/api/memory/episodes/${encodeURIComponent(episode.episodeId)}/archive`, { method: 'POST' });
    if (result.cards) {
      state.cards = { ...(state.cards || {}), cards: result.cards, total: result.cards.length };
    }
    await loadMemory();
    if (result.card) showCardReveal(result.card, true);
    else toast('已归档');
  } catch (error) {
    toast(error && error.message ? error.message : String(error), true);
  }
}


async function loadCards() {
  if (state.cardsLoading) return;
  state.cardsLoading = true;
  try {
    const data = await api('/api/cards');
    state.cards = data;
  } catch (error) {
    state.cards = { cards: [], faces: [], backs: [], total: 0 };
    toast(error && error.message ? error.message : String(error), true);
  } finally {
    state.cardsLoading = false;
  }
  if (state.view === 'cards') renderMain();
}

function renderCards() {
  const wrap = el('div', { class: 'panel' });
  const inner = el('div', { class: 'panel-inner settings-inner' });
  wrap.append(inner);
  inner.append(el('div', { class: 'settings-hero' },
    el('h1', {}, '记忆卡册'),
    el('p', {}, '学习、归档和彩蛋掉落的卡片都收在这里。点击卡片翻开，看看 agent 留下的寄语。')));
  if (!state.cards) {
    void loadCards();
    inner.append(el('div', { class: 'empty' }, '正在读取卡册…'));
    return wrap;
  }
  const section = cardCollectionSection();
  if (section) inner.append(section);
  return wrap;
}

function renderTerminal() {
  const wrap = el('div', { class: 'panel' });
  const inner = el('div', { class: 'panel-inner settings-inner terminal-page' });
  wrap.append(inner);
  inner.append(el('div', { class: 'settings-hero' },
    el('h1', {}, '终端'),
    el('p', {}, '直接在主界面运行外部 CLI；每次启动确认联网与写工作区，输出沿用壳的主题。')));
  inner.append(ptySection());
  return wrap;
}

async function loadMemory() {
  if (state.memoryLoading) return;
  state.memoryLoading = true;
  state.memoryError = null;
  try {
    const [episodes, lessons, gate, settings, cards] = await Promise.all([
      api('/api/memory/episodes?limit=100'),
      api('/api/memory/lessons?limit=50').catch(() => ({ lessons: [], total: 0 })),
      api('/api/gate').catch(() => null),
      api('/api/memory/settings').catch(() => null),
      api('/api/cards').catch(() => null),
    ]);
    state.cards = cards;
    state.memorySettings = settings;
    state.memory = {
      episodes: Array.isArray(episodes.episodes) ? episodes.episodes : [],
      summary: episodes.summary ?? null,
      lessons: Array.isArray(lessons.lessons) ? lessons.lessons : [],
      lessonTotal: lessons.total ?? 0,
      gate,
    };
  } catch (error) {
    state.memoryError = error && error.message ? error.message : String(error);
    state.memory = null;
  } finally {
    state.memoryLoading = false;
    if (state.view === 'memory') renderMain();
  }
}

function rewardText(episode) {
  if (episode.reward?.scalar === null || episode.reward?.scalar === undefined) return '未评分';
  const delta = episode.reward.delta === null || episode.reward.delta === undefined
    ? ''
    : ` · Δ${episode.reward.delta > 0 ? '+' : ''}${episode.reward.delta.toFixed(2)}`;
  return `r ${episode.reward.scalar.toFixed(2)}${delta}`;
}

function memoryDetail(episode) {
  const body = el('div', { class: 'node-panel' },
    el('div', { class: 'form-row' },
      el('span', { class: 'chip' }, episode.evidence === 'strong' ? '强证据' : '弱证据'),
      el('span', { class: 'chip' }, episode.learnable ? '可学习' : '不可学习'),
      el('span', { class: 'chip', 'data-tone': 'accent' }, rewardText(episode))));
  if (state.advancedInfo) body.append(kv('id', episode.episodeId));
  if (state.advancedInfo && episode.sessionId) body.append(kv('会话', episode.sessionId));
  if (state.advancedInfo && episode.runId) body.append(kv('运行', episode.runId));
  if (state.advancedInfo && episode.nodeId) body.append(kv('节点', episode.nodeId));
  body.append(kv('步骤', String(episode.actions.steps)));
  body.append(kv('工具', episode.actions.tools.join(' · ') || '—'));
  body.append(kv('文件', (episode.actions.filesChanged || []).join(' · ') || '—'));
  body.append(kv('token', `in ${episode.outcome.tokens.input} / out ${episode.outcome.tokens.output}`));
  if (episode.outcome.acceptance) body.append(kv('验收', `${episode.outcome.acceptance.passed}/${episode.outcome.acceptance.total}`));
  body.append(kv('时间', new Date(episode.ts).toLocaleString()));
  return body;
}

function confirmModelTokens(message) {
  return typeof window.confirm === 'function' ? window.confirm(message) : true;
}

function memoryLearningSection() {
  const settings = state.memorySettings;
  if (!settings) return el('div', {});
  const enabled = settings.modelLearning === true;
  return el('div', { class: 'settings-group', style: 'margin:8px 0 12px' },
    el('div', { class: 'settings-head' },
      el('h2', {}, '归档学习'),
      el('span', { class: 'chip', 'data-tone': enabled ? 'accent' : null }, enabled ? '允许模型 token' : '仅规则（不花 token）')),
    el('div', { class: 'hint-line' }, 'Episode 归档与规则抽取不花 token；开启后后台提炼会用模型补经验，随时可关。'),
    el('div', { class: 'form-row' },
      el('button', {
        class: enabled ? 'ghost-btn' : 'send-btn',
        onclick: async () => {
          const next = !enabled;
          if (next && !confirmModelTokens('开启后归档学习会调用模型、消耗 token，确认开启？')) return;
          try {
            await api('/api/memory/settings', { method: 'POST', body: { modelLearning: next, confirmToken: next } });
            await loadMemory();
            toast(next ? '已允许归档学习使用模型 token' : '已关闭模型归档学习');
          } catch (error) { toast(error && error.message ? error.message : String(error), true); }
        },
      }, enabled ? '关闭模型学习' : '允许模型学习（消耗 token）'),
      settings.llmAvailable === false ? el('span', { class: 'hint-line' }, '当前后端不可用（没有 API key）') : null));
}

function renderMemory() {
  const wrap = el('div', { class: 'panel' });
  const inner = el('div', { class: 'panel-inner settings-inner' });
  wrap.append(inner);

  if (!state.memory) {
    if (!state.memoryLoading && !state.memoryError) void loadMemory();
    inner.append(el('div', { class: 'empty' }, state.memoryError || '正在读取记忆库…'));
    return wrap;
  }

  const summary = state.memory.summary ?? {
    total: 0,
    strong: 0,
    weak: 0,
    learnable: 0,
    meanReward: null,
    recentDelta: null,
    corrupted: false,
    segments: [],
    lastHash: null,
  };
  inner.append(el('div', { class: 'settings-hero' },
    el('h1', {}, '记忆库'),
    el('p', {}, '事件化的经验库：只追加、哈希链、逐条 fsync；规则学习免费，模型学习需要你批准 token。')));
  inner.append(memoryLearningSection());
  inner.append(el('div', { class: 'form-row' },
    el('span', { class: 'chip' }, `Episode ${summary.total}`),
    el('span', { class: 'chip', 'data-tone': 'accent' }, `强证据 ${summary.strong}`),
    el('span', { class: 'chip' }, `弱证据 ${summary.weak}`),
    el('span', { class: 'chip' }, `可学习 ${summary.learnable}`),
    el('span', { class: 'chip' }, `均分 ${summary.meanReward === null ? '—' : summary.meanReward.toFixed(2)}`),
    el('span', { class: 'chip' }, `近期 Δr ${summary.recentDelta === null ? '—' : summary.recentDelta.toFixed(2)}`),
    summary.corrupted ? el('span', { class: 'chip', 'data-tone': 'err' }, '哈希链损坏') : null));
  inner.append(el('div', { class: 'hint-line', style: 'margin:8px 0 12px' },
    `${summary.segments.length} 个分段 · 链头 ${summary.lastHash ? `${summary.lastHash.slice(0, 18)}…` : '空'} · 只读`));

  if (state.memory.episodes.length === 0) {
    inner.append(el('div', { class: 'empty' }, '还没有 Episode：跑一轮对话或长程任务后再来。'));
  } else {
    for (const episode of state.memory.episodes) inner.append(memoryCard(episode));
  }

  // 经验（Lesson）：注入系统提示词的就是它们
  inner.append(el('div', { class: 'settings-head', style: 'margin:18px 0 8px' },
    el('h2', {}, `经验（${state.memory.lessonTotal ?? state.memory.lessons.length}）`),
    el('span', { class: 'hint-line' }, '抽取自 Episode；首轮按任务相关度注入 Capsule')));
  if (state.memory.lessons.length === 0) {
    inner.append(el('div', { class: 'empty' }, '还没有提炼出经验：跑一轮带测试/验收的任务。'));
  } else {
    for (const lesson of state.memory.lessons) inner.append(lessonCard(lesson));
  }

  // 晋升门控：候选 → 评测 → 人工批准 → 晋升/回滚
  inner.append(renderGateSection());

  // Capsule 预览：输入任务描述，看看会被注入什么
  const query = el('input', { class: 'mono', placeholder: '输入任务描述，预览会被注入的记忆…', style: 'flex:1' });
  const output = el('pre', { class: 'mono', style: 'white-space:pre-wrap;margin:8px 0 0;max-height:240px;overflow:auto' }, '');
  inner.append(el('div', { class: 'settings-group' },
    el('div', { class: 'settings-head' }, el('h2', {}, 'Capsule 预览')),
    el('div', { class: 'form-row' },
      query,
      el('button', { class: 'ghost-btn', onclick: async () => {
        try {
          const data = await api(`/api/memory/capsule?q=${encodeURIComponent(query.value || '')}`);
          output.textContent = data.text || '（没有相关记忆）';
        } catch (error) { output.textContent = error.message; }
      } }, '预览')),
    output));

  return wrap;
}

function lessonCard(lesson) {
  return el('div', { class: 'card' },
    el('div', { class: 'card-head' },
      el('h2', {}, lesson.kind),
      el('span', { class: 'chip', 'data-tone': 'accent' }, `conf ${Number(lesson.confidence).toFixed(2)}`),
      el('span', { class: 'chip' }, `支持 ${lesson.support}`),
      el('span', { class: 'spacer' }),
      el('span', { class: 'hint-line' }, lesson.signature === '*' ? '通用' : (lesson.appliesTo || []).join(' · ') || '任务内')),
    el('div', { class: 'card-body' }, el('div', { class: 'hint-line' }, lesson.text)));
}

/* ---------------------------------- 门控 ---------------------------------- */

const GATE_TONES = { draft: 'warn', evaluated: 'accent', approved: 'ok', promoted: 'ok', rejected: 'err' };

async function gatePost(path, body) {
  return api(path, { method: 'POST', body: body ?? {} });
}

function renderGateSection() {
  const section = el('div', {});
  const gate = state.memory?.gate;
  section.append(el('div', { class: 'settings-head', style: 'margin:18px 0 8px' },
    el('h2', {}, '晋升门控'),
    el('span', { class: 'hint-line' }, '评测通过 + 人工批准才会晋升；回滚只需一次点击')));
  if (!gate) {
    section.append(el('div', { class: 'empty' }, '门控不可用（memory 插件未启用）'));
    return section;
  }

  const current = gate.current ?? {};
  section.append(el('div', { class: 'form-row', style: 'margin-bottom:10px' },
    el('span', { class: 'chip', 'data-tone': 'accent' }, `当前 ${current.policyId || 'pol_base'}`),
    el('span', { class: 'chip' }, `n≥${gate.thresholds?.minSamples ?? '—'} · 胜率≥${gate.thresholds?.minWinRate ?? '—'} · 下界>${gate.thresholds?.minBootLB ?? 0}`),
    current.policyId && current.policyId !== 'pol_base'
      ? el('button', { class: 'ghost-btn', onclick: async () => {
          try { await gatePost('/api/gate/rollback', { by: 'user' }); await loadMemory(); }
          catch (error) { toast(error.message, true); }
        } }, '回滚到上一版')
      : null));

  // 新建候选
  const title = el('input', { class: 'mono', placeholder: '候选标题（例如：改完先跑测试）' });
  const why = el('input', { class: 'mono', placeholder: '为什么（失败簇/证据）' });
  const promptText = el('textarea', { placeholder: '要追加的系统提示词段（例如：改完先跑 pnpm test 再汇报）' });
  section.append(el('div', { class: 'settings-group' },
    el('div', { class: 'settings-head' }, el('h2', {}, '新建候选')),
    el('div', { class: 'form-row' }, title, why),
    promptText,
    el('div', { class: 'form-row' },
      el('button', { class: 'ghost-btn', onclick: async () => {
        try {
          if (!title.value.trim() || !why.value.trim() || !promptText.value.trim()) return toast('标题 / 理由 / 提示词都要填', true);
          await gatePost('/api/gate/candidates', {
            kind: 'prompt',
            title: title.value.trim(),
            why: why.value.trim(),
            specPatch: { promptSections: [{ name: `policy.${Date.now().toString(36)}`, text: promptText.value.trim() }] },
          });
          await loadMemory();
          toast('候选已创建：先用 trials 评测再批准');
        } catch (error) { toast(error.message, true); }
      } }, '创建候选'))));

  section.append(el('div', { class: 'form-row', style: 'margin:8px 0 4px' },
    el('button', { class: 'ghost-btn', onclick: async () => {
      if (!confirmModelTokens('从失败簇生成候选会调用模型、消耗 token，继续？')) return;
      try {
        const result = await gatePost('/api/gate/generate', { kind: 'prompt', confirmToken: true });
        await loadMemory();
        toast(result.created?.length ? `生成了 ${result.created.length} 条候选` : `没有生成：${(result.skipped ?? []).join('；')}`, !result.created?.length);
      } catch (error) { toast(error.message, true); }
    } }, '从失败簇生成候选'),
    el('button', { class: 'ghost-btn', onclick: async () => {
      if (!confirmModelTokens('生成工具插件会调用模型、消耗 token，继续？')) return;
      try {
        const result = await gatePost('/api/gate/generate', { kind: 'tool-plugin', confirmToken: true });
        await loadMemory();
        toast(result.created?.length ? `生成了工具插件候选：${result.created[0].artifact?.pluginId ?? ''}` : `没有生成：${(result.skipped ?? []).join('；')}`, !result.created?.length);
      } catch (error) { toast(error.message, true); }
    } }, '生成工具插件'),
    el('span', { class: 'hint-line' }, '生成只是候选：仍要 trials 评测 + 人工批准')));

  const candidates = gate.candidates ?? [];
  if (gate.canary) {
    const verdict = gate.canary.lastVerdict;
    section.append(el('div', { class: 'settings-group' },
      el('div', { class: 'settings-head' },
        el('h2', {}, '灰度中'),
        el('span', { class: 'chip', 'data-tone': 'accent' }, `${gate.canary.policyId} · ${Math.round(gate.canary.ratio * 100)}%`),
        el('span', { class: 'spacer' }),
        verdict ? el('span', { class: 'chip', 'data-tone': verdict.state === 'rollback' ? 'err' : verdict.state === 'promote' ? 'ok' : 'warn' }, `${verdict.state} · n=${verdict.n} · LB ${verdict.bootLB}`) : el('span', { class: 'hint-line' }, '等待样本')),
      el('div', { class: 'form-row' },
        el('button', { class: 'send-btn', onclick: async () => {
          try { await gatePost('/api/policy/promote-canary', { by: 'user' }); await loadMemory(); toast('灰度已转正'); }
          catch (error) { toast(error.message, true); }
        } }, '转正'),
        el('button', { class: 'ghost-btn', onclick: async () => {
          try { await gatePost('/api/policy/rollback-canary', { by: 'user' }); await loadMemory(); toast('已回滚灰度'); }
          catch (error) { toast(error.message, true); }
        } }, '回滚'))));
  }
  if (candidates.length === 0) {
    section.append(el('div', { class: 'empty' }, '还没有候选。'));
    return section;
  }
  for (const candidate of candidates) section.append(gateCandidateCard(candidate));

  const achievements = gate.achievements ?? [];
  if (achievements.length > 0) {
    section.append(el('div', { class: 'settings-head', style: 'margin:14px 0 8px' }, el('h2', {}, `成就（${achievements.length}）`)));
    for (const achievement of achievements) {
      section.append(el('div', { class: 'card' },
        el('div', { class: 'card-head' },
          el('h2', {}, achievement.title),
          el('span', { class: 'chip', 'data-tone': 'ok' }, '成就'),
          el('span', { class: 'spacer' }),
          el('span', { class: 'hint-line' }, `${achievement.policy?.from ?? 'base'} → ${achievement.policy?.to ?? ''}`)),
        el('div', { class: 'card-body' },
          el('div', { class: 'hint-line' }, achievement.lesson),
          el('div', { class: 'form-row', style: 'margin-top:6px' },
            el('span', { class: 'chip' }, `n ${achievement.evidence?.n}`),
            el('span', { class: 'chip' }, `Δ ${achievement.evidence?.delta}`),
            el('span', { class: 'chip' }, `胜率 ${achievement.evidence?.winRate}`),
            el('span', { class: 'chip' }, `LB ${achievement.evidence?.bootLB}`),
            el('span', { class: 'chip' }, `批准 ${achievement.approvedBy || 'user'}`)))));
    }
  }
  return section;
}

function gateCandidateCard(candidate) {
  const evaluation = candidate.evaluation;
  const body = el('div', { class: 'card-body' }, el('div', { class: 'hint-line' }, candidate.why));
  if (candidate.artifact) {
    body.append(el('div', { class: 'form-row', style: 'margin-top:6px' },
      el('span', { class: 'chip', 'data-tone': 'accent' }, `插件 ${candidate.artifact.pluginId}`),
      el('span', { class: 'chip' }, `${Object.keys(candidate.artifact.files || {}).length} 个文件`),
      el('span', { class: 'chip' }, `${(candidate.artifact.cases || []).length} 条契约用例`),
      candidate.contract
        ? el('span', { class: 'chip', 'data-tone': candidate.contract.ok ? 'ok' : 'err' }, candidate.contract.ok ? '契约通过' : '契约未过')
        : null));
  }
  if (evaluation) {
    body.append(el('div', { class: 'form-row', style: 'margin-top:6px' },
      el('span', { class: 'chip' }, `n ${evaluation.n}`),
      el('span', { class: 'chip' }, `胜率 ${evaluation.winRate}`),
      el('span', { class: 'chip' }, `Δ ${evaluation.meanDelta}`),
      el('span', { class: 'chip' }, `LB ${evaluation.bootLB}`),
      el('span', { class: 'chip', 'data-tone': evaluation.pass ? 'ok' : 'err' }, evaluation.pass ? '评测通过' : evaluation.reasons.join('；'))));
  }
  if (candidate.status === 'draft' || candidate.status === 'evaluated') {
    const trials = el('textarea', { placeholder: 'trials JSON：[{"current":{"reward":1,"hardFloor":true,"cost":0},"candidate":{"reward":1.4,"hardFloor":true,"cost":0}}]' });
    body.append(el('div', { class: 'settings-group' },
      el('div', { class: 'settings-head' }, el('h2', {}, '评测输入（trials JSON）')),
      trials,
      el('div', { class: 'form-row' },
        el('button', { class: 'ghost-btn', onclick: async () => {
          try {
            const parsed = JSON.parse(trials.value);
            if (!Array.isArray(parsed)) throw new Error('trials 必须是数组');
            await gatePost(`/api/gate/candidates/${candidate.candidateId}/evaluate`, { trials: parsed });
            await loadMemory();
          } catch (error) { toast(error.message, true); }
        } }, '评测'),
        evaluation?.pass ? el('button', { class: 'send-btn', onclick: async () => {
          try {
            const result = await gatePost(`/api/gate/candidates/${candidate.candidateId}/approve`, { approvedBy: 'user' });
            if (result?.cards) state.cards = { ...(state.cards || {}), cards: result.cards, total: result.cards.length };
            await loadMemory();
            if (result?.card) showCardReveal(result.card, true);
            toast(result?.installed ? `已晋升并安装插件 ${result.installed.pluginId}，重启后生效` : '已晋升：新策略对新会话生效');
          } catch (error) { toast(error.message, true); }
        } }, candidate.artifact ? '批准并安装' : '批准并晋升') : null,
        evaluation?.pass && !candidate.artifact ? el('button', { class: 'ghost-btn', onclick: async () => {
          try {
            await gatePost(`/api/gate/candidates/${candidate.candidateId}/approve`, { approvedBy: 'user', canary: true, ratio: 0.2 });
            await loadMemory();
            toast('已进入灰度：20% 新会话使用，指标变差会自动回滚');
          } catch (error) { toast(error.message, true); }
        } }, '灰度 20%') : null,
        el('button', { class: 'ghost-btn', onclick: async () => {
          try {
            await gatePost(`/api/gate/candidates/${candidate.candidateId}/reject`, { reason: '手动拒绝' });
            await loadMemory();
          } catch (error) { toast(error.message, true); }
        } }, '拒绝'))));
  }
  return el('div', { class: 'card' },
    el('div', { class: 'card-head' },
      el('h2', {}, candidate.title),
      el('span', { class: 'chip', 'data-tone': GATE_TONES[candidate.status] || 'warn' }, candidate.status),
      el('span', { class: 'spacer' }),
      el('span', { class: 'hint-line' }, candidate.kind)),
    body);
}

function memoryCard(episode) {
  const tone = episode.learnable ? 'ok' : episode.evidence === 'weak' ? 'warn' : 'err';
  return el('div', { class: 'card' },
    el('div', { class: 'card-head' },
      el('h2', {}, episode.kind === 'baseline' ? '基线' : episode.kind === 'node' ? `节点 ${episode.nodeId || ''}` : '会话轮次'),
      el('span', { class: 'chip', 'data-tone': tone }, episode.outcome.status),
      el('span', { class: 'spacer' }),
      el('span', { class: 'hint-line' }, new Date(episode.ts).toLocaleString()),
      el('span', { class: 'chip', 'data-tone': 'accent' }, rewardText(episode))),
    el('div', { class: 'card-body' },
      episode.task && episode.task.brief ? el('div', { class: 'hint-line' }, episode.task.brief) : null,
      el('div', { class: 'form-row', style: 'margin-top:8px' },
        el('span', { class: 'chip' }, `step ${episode.actions.steps}`),
        el('span', { class: 'chip' }, `in ${episode.outcome.tokens.input} / out ${episode.outcome.tokens.output}`),
        episode.actions.tools.length ? el('span', { class: 'chip' }, episode.actions.tools.join(' · ')) : null,
        (episode.actions.filesChanged || []).length ? el('span', { class: 'chip' }, `${episode.actions.filesChanged.length} 个文件`) : null,
        el('span', { class: 'chip' }, episode.evidence === 'strong' ? '强证据' : '弱证据'),
        episode.archived
          ? el('span', { class: 'chip', 'data-tone': 'accent' }, '已归档')
          : el('button', { class: 'ghost-btn', type: 'button', onclick: () => archiveEpisode(episode) }, '归档'))));
}

function renderAgents() {
  const enabledModes = new Set((state.modes || []).map((mode) => mode.id));
  const modes = ['standard', 'ptc', 'long-horizon'].filter((mode) => mode === 'standard' || enabledModes.has(mode));
  const labels = { standard: '标准', ptc: 'PTC', 'long-horizon': '长程' };
  if (!state.agents[state.agentMode] || !modes.includes(state.agentMode)) state.agentMode = modes.find((mode) => state.agents[mode]) || 'standard';
  const agent = state.agents[state.agentMode];

  const wrap = el('div', { class: 'panel' });
  const inner = el('div', { class: 'panel-inner settings-inner' });
  wrap.append(inner);

  inner.append(el('div', { class: 'settings-hero' },
    el('h1', {}, 'Agent 配置'),
    el('p', {}, '每个模式一份默认 agent：模型、工具、边界、沙箱、推理强度、权限、上下文与压缩。不是角色。'),
    el('div', { class: 'settings-kv' },
      adv(el('span', {}, `存储：${state.agentsPath || '.harness/agents.json'}`)),
      el('span', {}, '改完重启服务生效'))));

  inner.append(el('div', { class: 'agent-tabs' }, ...modes.map((mode) => el('button', {
    class: 'agent-tab',
    type: 'button',
    'data-active': mode === state.agentMode ? '1' : '0',
    disabled: state.agents[mode] ? null : 'disabled',
    onclick: () => { state.agentMode = mode; state.agentTab = 'config'; render(); },
  }, labels[mode], el('small', {}, mode)))));

  const externalTabs = [
    ['config', 'Agent 配置', null],
    ...(state.externalConsole?.available ? [['console', '外部 CLI 控制台', null]] : []),
    ...(state.pty?.available ? [['terminal', 'PTY 终端', null]] : []),
  ];
  if (!externalTabs.some(([id]) => id === state.agentTab)) state.agentTab = 'config';
  inner.append(el('div', { class: 'agent-tabs agent-section-tabs' }, ...externalTabs.map(([id, label]) => el('button', {
    class: 'agent-tab',
    type: 'button',
    'data-active': state.agentTab === id ? '1' : '0',
    onclick: () => { state.agentTab = id; render(); },
  }, label))));

  if (state.agentTab === 'console') {
    inner.append(externalConsoleSection());
    return wrap;
  }
  if (state.agentTab === 'terminal') {
    inner.append(ptySection());
    return wrap;
  }

  if (!agent) {
    inner.append(el('div', { class: 'empty' }, '这个模式没有 agent 配置。'));
    return wrap;
  }

  inner.append(el('div', { class: 'settings-group' },
    el('div', { class: 'settings-head' }, el('h2', {}, `${labels[state.agentMode]} · 模型`)),
    el('div', { class: 'agent-grid' },
      field('Provider', textareaOf(agent.model?.provider || '', (value) => { agent.model = { ...(agent.model || {}), provider: value.trim() }; })),
      field('模型名', textareaOf(agent.model?.model || '', (value) => { agent.model = { ...(agent.model || {}), model: value.trim() }; })),
      field('Base URL', textareaOf(agent.model?.baseUrl || '', (value) => { agent.model = { ...(agent.model || {}), baseUrl: value.trim() || undefined }; })),
      field('API Key 环境变量', textareaOf(agent.model?.apiKeyEnv || '', (value) => { agent.model = { ...(agent.model || {}), apiKeyEnv: value.trim() || undefined }; })))));

  inner.append(el('div', { class: 'settings-group' },
    el('div', { class: 'settings-head' }, el('h2', {}, '工具菜单')),
    toolPalette(agent, { onChange: render })));

  inner.append(el('div', { class: 'settings-group' },
    el('div', { class: 'settings-head' }, el('h2', {}, '边界与沙箱')),
    el('div', { class: 'agent-grid' },
      field('可读 glob（每行一条）', textareaOf(agentScopeText(agent, 'read'), (value) => setAgentScope(agent, 'read', value))),
      field('可写 glob（每行一条）', textareaOf(agentScopeText(agent, 'write'), (value) => setAgentScope(agent, 'write', value))),
      field('拒绝 glob（每行一条）', textareaOf(agentScopeText(agent, 'deny'), (value) => setAgentScope(agent, 'deny', value))),
      field('沙箱', selectOf(['read-only', 'workspace-write', 'danger-full-access'], agent.sandbox || 'workspace-write', (value) => { agent.sandbox = value; })))));

  inner.append(el('div', { class: 'settings-group' },
    el('div', { class: 'settings-head' }, el('h2', {}, '执行与上下文')),
    el('div', { class: 'agent-grid' },
      field('执行后端', selectOf(['llm', ...state.agentBackends.map((item) => item.id)], agent.backend || 'llm', (value) => { agent.backend = value; })),
      field('外部 agent 写工作区', (() => {
        const box = el('input', { type: 'checkbox', checked: agent.externalApproved ? '1' : null });
        box.addEventListener('change', () => { agent.externalApproved = Boolean(box.checked); });
        return el('label', { class: 'hint-line' }, box, ' 允许 workspace-write / danger（保存即视为启动审批）');
      })()),
      field('外部 agent 联网', (() => {
        const box = el('input', { type: 'checkbox', checked: agent.externalNetworkApproved ? '1' : null });
        box.addEventListener('change', () => { agent.externalNetworkApproved = Boolean(box.checked); });
        return el('label', { class: 'hint-line' }, box, ' CLI 必须能访问自己的 API；交互 CLI 仍逐次审批，Web 勾选即授权');
      })()),
      field('推理强度', selectOf(['low', 'medium', 'high'], agent.reasoningEffort || 'medium', (value) => { agent.reasoningEffort = value; })),
      field('默认权限', selectOf(['read-only', 'workspace-write', 'danger-full-access'], agent.permission || 'workspace-write', (value) => { agent.permission = value; })),
      field('上下文窗口（token）', numberOf(agent.context?.window ?? 64000, (value) => { agent.context = { ...(agent.context || {}), window: value }; })),
      field('自动压缩', selectOf(['true', 'false'], agent.compaction?.enabled === false ? 'false' : 'true', (value) => { agent.compaction = { ...(agent.compaction || {}), enabled: value === 'true' }; })),
      field('压缩阈值（0–1）', numberOf(agent.compaction?.thresholdRatio ?? 0.75, (value) => { agent.compaction = { ...(agent.compaction || {}), thresholdRatio: value }; })),
      field('压缩保留（0–1）', numberOf(agent.compaction?.retainRatio ?? 0.16, (value) => { agent.compaction = { ...(agent.compaction || {}), retainRatio: value }; })))));

  inner.append(externalConsoleSection());
  inner.append(ptySection());

  inner.append(el('div', { class: 'form-row' },
    el('button', { class: 'send-btn', type: 'button', onclick: saveAgents }, '保存 Agent 配置'),
    adv(el('span', { class: 'hint-line' }, '保存写入 .harness/agents.json；基础插件与模式插件仍由「插件」页管理'))));

  return wrap;
}

function field(label, control) {
  return el('div', { class: 'field' }, el('label', {}, label), control);
}
function inputOf(value, onChange) {
  const node = el('input', { type: 'text', value: value ?? '' });
  node.addEventListener('change', () => onChange(node.value));
  return node;
}
function numberOf(value, onChange) {
  const node = el('input', { type: 'number', value: value ?? '' });
  node.addEventListener('change', () => onChange(node.value === '' ? undefined : Number(node.value)));
  return node;
}
function textareaOf(value, onChange) {
  const node = el('textarea', {}, value ?? '');
  node.addEventListener('change', () => onChange(node.value));
  return node;
}
function selectOf(options, value, onChange) {
  const node = el('select', {}, ...options.map((option) => el('option', { value: option, selected: option === value ? '1' : null }, option)));
  node.addEventListener('change', () => onChange(node.value));
  return node;
}
function lines(text) {
  return text.split('\n').map((line) => line.trim()).filter(Boolean);
}

/* ---------------------------------- 右栏 ---------------------------------- */

function openRight(title, body, options = {}) {
  const bar = $('#rightbar');
  // 面板里点工具卡会重建整块内容：把滚动位置带上，别每点一次就跳回顶部
  const previous = options.keepScroll ? document.querySelector('.rightbar-body')?.scrollTop ?? 0 : 0;
  bar.textContent = '';
  const content = el('div', { class: 'rightbar-body' }, body);
  bar.append(
    el('div', { class: 'rightbar-head' }, el('span', { class: 't' }, title),
      el('button', { class: 'icon-btn', onclick: closeRight }, '✕')),
    content,
  );
  if (previous) content.scrollTop = previous;
  $('#frame').dataset.right = 'open';
}

function closeRight() {
  $('#frame').dataset.right = 'closed';
  $('#rightbar').textContent = '';
}

/* ---------------------------------- 标题栏与菜单（桌面端） ---------------------------------- */

function updateTitlebarTitle() {
  const node = document.getElementById('tb-title');
  if (node) node.textContent = viewTitleText();
}

function editAction(action) {
  if (window.adm && window.adm.edit) {
    void window.adm.edit(action);
    return;
  }
  document.execCommand(action);
}

function desktopCall(name) {
  const fn = window.adm && window.adm[name];
  if (typeof fn !== 'function') {
    toast('这个操作只在桌面端可用', true);
    return;
  }
  const result = fn();
  if (result && typeof result.catch === 'function') result.catch((error) => toast(error.message, true));
}

function showContextInspector() {
  const mode = sessionMode();
  const agent = state.agents[mode] || {};
  const pluginRows = state.plugins.map((plugin) => el('div', { class: 'hint-line' },
    `${plugin.state === 'failed' ? '✗' : plugin.enabled ? '✓' : '·'} ${plugin.title || plugin.id}${plugin.error ? `：${plugin.error}` : ''}`));
  openRight('上下文检查器', el('div', { class: 'ctx-inspector' },
    card('当前 Agent',
      el('div', { class: 'hint-line' }, `模式：${mode}`),
      el('div', { class: 'hint-line' }, `后端：${agent.backend || 'llm'}`),
      el('div', { class: 'hint-line' }, `模型：${agent.model?.model || sessionModel() || '默认'}`),
      el('div', { class: 'hint-line' }, `沙箱：${agent.sandbox || 'workspace-write'}`)),
    card('工具', el('div', { class: 'hint-line' }, `${(agent.tools?.include || []).join(' · ') || '未配置'}`)),
    card('MCP', el('div', { class: 'hint-line' }, state.mcpTools.length ? state.mcpTools.map((item) => item.name).join(' · ') : '未连接')),
    card('插件', ...pluginRows)));
}

function showSessionInfo() {
  const session = state.sessions.find((item) => item.id === state.sessionId);
  const messages = state.chat.nodes.filter((node) => node.kind === 'message').length;
  const tools = state.chat.nodes.filter((node) => node.kind === 'tool').length;
  const facts = [
    `会话：${state.advancedInfo ? (state.sessionId ?? '（未选中）') : (state.sessionId ? '进行中' : '未选中')}`,
    `标题：${session?.title || '—'}`,
    `模型：${session?.model || '—'}`,
    `创建时间：${session?.createdAt || '—'}`,
    `消息节点：${messages}`,
    `工具调用：${tools}`,
    `待审批：${state.chat.approvals.length}`,
    `运行状态：${state.chat.running ? '执行中' : '空闲'}`,
  ];
  openRight('会话信息', el('pre', { class: 'mono' }, facts.join('\n')));
}

const MENUS = {
  session: {
    label: '会话',
    items: [
      { label: '新建会话', shortcut: 'Ctrl+N', run: newSession },
      { label: '刷新会话列表', run: () => loadSessions() },
      { label: '会话信息', run: showSessionInfo },
      { sep: true },
      { label: '打开工作区', run: () => desktopCall('openWorkspace') },
      { label: '打开日志', run: () => desktopCall('openLog') },
    ],
  },
  edit: {
    label: '编辑',
    items: [
      { label: '撤销', shortcut: 'Ctrl+Z', run: () => editAction('undo') },
      { label: '重做', shortcut: 'Ctrl+Shift+Z', run: () => editAction('redo') },
      { sep: true },
      { label: '剪切', shortcut: 'Ctrl+X', run: () => editAction('cut') },
      { label: '复制', shortcut: 'Ctrl+C', run: () => editAction('copy') },
      { label: '粘贴', shortcut: 'Ctrl+V', run: () => editAction('paste') },
      { sep: true },
      { label: '全选', shortcut: 'Ctrl+A', run: () => editAction('selectAll') },
    ],
  },
  app: {
    label: '应用',
    items: () => [
      { label: 'Agent 配置', run: () => go('editor') },
      { label: '任务图', run: () => go('graph') },
      ...(longTaskStarted() ? [{ label: '运行视图', run: () => go('runs') }] : []),
      { label: '卡册', run: () => go('cards') },
      { sep: true },
      { label: '重启 agent 服务', run: () => desktopCall('restart') },
    ],
  },
  settings: {
    label: '设置',
    items: [
      { label: '应用设置', shortcut: 'Ctrl+,', run: () => go('settings') },
      { sep: true },
      { label: '关于 ChangZheng ADM', run: () => desktopCall('about') },
    ],
  },
};

function closeMenu() {
  if (state.menuPanel) {
    state.menuPanel.remove();
    state.menuPanel = null;
  }
  for (const button of document.querySelectorAll('.tb-menu-btn[data-open="1"]')) button.removeAttribute('data-open');
  state.menu = null;
}

function openMenu(key, anchor) {
  closeMenu();
  const menu = MENUS[key];
  if (!menu || !anchor) return;
  const items = typeof menu.items === 'function' ? menu.items() : menu.items;
  const rect = anchor.getBoundingClientRect();
  const panel = el('div', {
    class: 'tb-pop',
    style: `left:${Math.round(rect.left)}px; top:${Math.round(rect.bottom + 6)}px`,
  },
    el('div', { class: 'tb-pop-label' }, menu.label),
    ...items.map((item) => item.sep
      ? el('div', { class: 'tb-pop-sep' })
      : el('button', {
          class: 'tb-pop-item',
          disabled: item.disabled ? '1' : null,
          onclick: () => {
            closeMenu();
            item.run();
          },
        },
        el('span', { class: 'tb-pop-text' }, item.label),
        el('span', { class: 'tb-pop-key' }, item.shortcut || ''))));
  document.body.append(panel);
  anchor.setAttribute('data-open', '1');
  state.menu = key;
  state.menuPanel = panel;
}

function toggleMenu(key, anchor) {
  if (state.menu === key) {
    closeMenu();
    return;
  }
  openMenu(key, anchor);
}

/* 自绘窗口按钮：DSH 的 caption 行右侧是原生 button 叠层，这里用同一几何自绘，行为一致且可测 */
const ICON_PANEL = '<svg width="14" height="14" viewBox="0 0 16 16"><rect x="1.5" y="2.5" width="13" height="11" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.1"/><path d="M5.8 2.7v10.6" stroke="currentColor" stroke-width="1.1"/></svg>';
const ICON_MIN = '<svg width="10" height="10" viewBox="0 0 10 10"><path d="M0 5.5h10" stroke="currentColor" stroke-width="1"/></svg>';
const ICON_MAX = '<svg width="10" height="10" viewBox="0 0 10 10"><rect x=".5" y=".5" width="9" height="9" fill="none" stroke="currentColor"/></svg>';
const ICON_RESTORE = '<svg width="10" height="10" viewBox="0 0 10 10"><rect x=".5" y="2.5" width="7" height="7" fill="none" stroke="currentColor"/><path d="M2.5 2.5V.5h7v7h-2" fill="none" stroke="currentColor"/></svg>';
const ICON_CLOSE = '<svg width="10" height="10" viewBox="0 0 10 10"><path d="M.7.7l8.6 8.6M9.3.7L.7 9.3" stroke="currentColor" stroke-width="1.1"/></svg>';

function winButton(action, title, icon, id) {
  return el('button', {
    class: `tb-win${action === 'close' ? ' close' : ''}`,
    id: id || null,
    title,
    html: icon,
    onclick: () => controlWindow(action),
  });
}

function applyMaximized(maximized) {
  const button = document.getElementById('tb-max');
  if (!button) return;
  button.innerHTML = maximized ? ICON_RESTORE : ICON_MAX;
  button.title = maximized ? '还原' : '最大化';
}

async function controlWindow(action) {
  if (!window.adm || !window.adm.windowControl) return;
  try {
    const result = await window.adm.windowControl(action);
    if (result && typeof result.maximized === 'boolean') applyMaximized(result.maximized);
  } catch (error) {
    toast(error && error.message ? error.message : String(error), true);
  }
}

function installTitlebar() {
  document.body.classList.add('has-titlebar');
  document.documentElement.dataset.admDesktop = '1';
  const bar = el('header', {
    id: 'titlebar',
    class: 'titlebar',
    ondblclick: () => controlWindow('maximize'),
  },
    el('button', { class: 'tb-icon', title: '收起/展开侧栏 (Ctrl+B)', html: ICON_PANEL, onclick: toggleSidebar }),
    el('nav', { class: 'tb-menus' }, ...['session', 'app', 'settings', 'edit'].map((key) =>
      el('button', {
        class: 'tb-menu-btn',
        'data-menu': key,
        onclick: (event) => toggleMenu(key, event.currentTarget),
      }, MENUS[key].label))),
    el('div', { class: 'tb-title', id: 'tb-title' }, viewTitleText()),
    el('div', { class: 'tb-window-controls' },
      winButton('minimize', '最小化', ICON_MIN),
      winButton('maximize', '最大化', ICON_MAX, 'tb-max'),
      winButton('close', '关闭', ICON_CLOSE)),
  );
  document.body.prepend(bar);
  document.addEventListener('click', (event) => {
    if (!state.menu) return;
    if (event.target.closest('#titlebar') || event.target.closest('.tb-pop')) return;
    closeMenu();
  });
  if (window.adm.windowState) {
    window.adm.windowState()
      .then((snapshot) => applyMaximized(Boolean(snapshot && snapshot.maximized)))
      .catch(() => {});
  }
  if (window.adm.onWindowMaximized) window.adm.onWindowMaximized(applyMaximized);
}

/* ---------------------------------- 设置（应用内） ---------------------------------- */

const SETTINGS_SECTION_IDS = {
  界面: 'settings-ui',
  工作区: 'settings-general',
  模型: 'settings-model',
  更新: 'settings-update',
  关于: 'settings-about',
};

function settingsGroup(title, hint, rows) {
  return el('section', { class: 'settings-group', id: SETTINGS_SECTION_IDS[title] || null },
    el('div', { class: 'settings-head' },
      el('h2', {}, title),
      hint ? el('span', {}, hint) : null),
    el('div', { class: 'settings-rows' }, ...rows));
}

function settingsRow(label, control, hint) {
  return el('div', { class: 'settings-row' },
    el('div', { class: 'settings-label' },
      el('span', {}, label),
      hint ? el('small', {}, hint) : null),
    el('div', { class: 'settings-control' }, control));
}

function settingsInput(value, onInput, options = {}) {
  const node = el('input', {
    type: options.type || 'text',
    value: value === undefined || value === null ? '' : String(value),
    class: options.mono === false ? null : 'mono',
    placeholder: options.placeholder || '',
    spellcheck: 'false',
  });
  node.addEventListener('input', () => onInput(node.value));
  return node;
}

function approvalRulesSection() {
  const section = el('div', { class: 'settings-group' },
    el('div', { class: 'settings-head' },
      el('h2', {}, '审批白名单'),
      el('span', { class: 'hint-line' }, '命中即跳过审批；不放宽 scope 与沙箱')));
  const rules = state.approvalRules || [];
  if (rules.length === 0) {
    section.append(el('div', { class: 'empty' }, '还没有白名单规则：审批弹窗里点「总是允许」会加一条。'));
    return section;
  }
  for (const rule of rules) {
    section.append(el('div', { class: 'form-row' },
      el('span', { class: 'chip' }, rule.tool),
      el('code', { class: 'mono', style: 'flex:1' }, rule.match),
      el('button', {
        class: 'ghost-btn',
        onclick: async () => {
          try {
            const data = await api(`/api/approvals/${encodeURIComponent(rule.id)}`, { method: 'DELETE' });
            state.approvalRules = data.rules ?? [];
            renderMain();
            toast('已移除白名单规则');
          } catch (error) { toast(error && error.message ? error.message : String(error), true); }
        },
      }, '移除')));
  }
  return section;
}

function loadDesktopSettings() {
  if (state.settingsLoading || state.desktopConfig) return;
  state.settingsLoading = true;
  state.settingsError = null;
  Promise.all([window.adm.getConfig(), window.adm.versions()])
    .then(([config, versions]) => {
      state.desktopConfig = config;
      state.desktopDraft = { ...config };
      state.desktopVersions = versions;
    })
    .catch((error) => {
      state.settingsError = error && error.message ? error.message : String(error);
    })
    .finally(() => {
      state.settingsLoading = false;
      renderMain();
    });
}

async function saveDesktopSettings() {
  if (!window.adm || !state.desktopDraft) return;
  const draft = { ...state.desktopDraft };
  try {
    toast('正在保存并重启 agent 服务…');
    await window.adm.saveConfig(draft);
    state.desktopConfig = null;
    state.desktopDraft = null;
    toast('已保存，服务正在重启');
  } catch (error) {
    toast(error && error.message ? error.message : String(error), true);
  }
}

async function loadSnapshots() {
  if (!state.sessionId || state.snapshotsLoading) return;
  state.snapshotsLoading = true;
  try {
    const data = await api(`/api/snapshots?session=${encodeURIComponent(state.sessionId)}`);
    state.snapshots = data.snapshots || [];
  } catch (error) {
    state.snapshots = [];
    toast(error.message, true);
  } finally {
    state.snapshotsLoading = false;
    renderMain();
  }
}

async function showSnapshot(id) {
  if (state.snapshotDetail && state.snapshotDetail.id === id) {
    state.snapshotDetail = null;
    renderMain();
    return;
  }
  try {
    const data = await api(`/api/snapshots/${encodeURIComponent(id)}`);
    state.snapshotDetail = {
      id,
      before: String(data.before ?? ''),
      current: String(data.current ?? ''),
      existed: Boolean(data.snapshot?.existed),
    };
    renderMain();
  } catch (error) {
    toast(error.message, true);
  }
}

async function restoreSnapshot(id) {
  if (!window.confirm('恢复这个快照会覆盖当前文件内容，继续？')) return;
  try {
    await api(`/api/snapshots/${encodeURIComponent(id)}/restore`, { method: 'POST' });
    toast('已恢复到写前内容');
    state.snapshots = null;
    state.snapshotDetail = null;
    renderMain();
  } catch (error) {
    toast(error.message, true);
  }
}

function snapshotsSection() {
  const wrap = el('div', { class: 'settings-group' });
  wrap.append(el('div', { class: 'settings-group-head' },
    el('h2', {}, t('snapshots.title', '文件快照')),
    el('p', {}, t('snapshots.subtitle', '每次 write/edit/apply_patch 前自动保存；可查看差异并一键恢复。'))));
  const list = el('div', { class: 'snapshots-list' });
  if (!state.sessionId) {
    list.append(el('div', { class: 'empty' }, t('snapshots.noSession', '先打开一个会话再查看它产生的快照。')));
  } else if (state.snapshots === null) {
    loadSnapshots();
    list.append(el('div', { class: 'empty' }, '正在读取快照…'));
  } else if (state.snapshots.length === 0) {
    list.append(el('div', { class: 'empty' }, t('snapshots.empty', '这个会话还没有文件快照。')));
  } else {
    for (const snapshot of state.snapshots.slice(0, 50)) {
      const row = el('div', { class: 'snapshot-row' });
      const meta = el('div', { class: 'snapshot-meta' },
        el('code', {}, snapshot.path),
        el('span', {}, new Date(snapshot.createdAt).toLocaleString()),
        el('span', {}, snapshot.existed ? '修改前' : '新建前（恢复会删除）'));
      const actions = el('div', { class: 'settings-inline' },
        el('button', { class: 'ghost-btn', onclick: () => showSnapshot(snapshot.id) }, t('snapshots.compare', '对比')),
        el('button', { class: 'ghost-btn', onclick: () => restoreSnapshot(snapshot.id) }, t('snapshots.restore', '恢复')));
      row.append(meta, actions);
      if (state.snapshotDetail && state.snapshotDetail.id === snapshot.id) {
        row.append(el('div', { class: 'snapshot-diff' },
          el('div', { class: 'snapshot-diff-col' },
            el('strong', {}, '写前（-）'),
            el('pre', {}, state.snapshotDetail.before.slice(0, 6000) || '（文件原本不存在）')),
          el('div', { class: 'snapshot-diff-col' },
            el('strong', {}, '当前（+）'),
            el('pre', {}, state.snapshotDetail.current.slice(0, 6000)))));
      }
      list.append(row);
    }
  }
  wrap.append(list);
  return wrap;
}

async function loadProvidersUI() {
  if (state.providersLoading) return;
  state.providersLoading = true;
  try {
    const data = await api('/api/providers');
    state.providers = data.providers || {};
    state.providerKeySet = data.keySet || {};
    state.providersDefault = data.defaultProvider || null;
  } catch (error) {
    state.providers = {};
    toast(error.message, true);
  } finally {
    state.providersLoading = false;
    renderMain();
  }
}

async function editProviders() {
  const draft = JSON.stringify({ defaultProvider: state.providersDefault, providers: state.providers }, null, 2);
  const raw = typeof window.prompt === 'function' ? window.prompt('编辑供应商（JSON；密钥只写环境变量名）', draft) : null;
  if (raw === null || raw === undefined) return;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    toast(`JSON 不合法：${error.message}`, true);
    return;
  }
  try {
    const data = await api('/api/providers', { method: 'PUT', body: parsed });
    state.providers = data.providers || {};
    state.providersDefault = data.defaultProvider || null;
    toast('供应商配置已保存');
    await loadProvidersUI();
  } catch (error) {
    toast(error.message, true);
  }
}

async function testProvider(provider) {
  const model = typeof window.prompt === 'function'
    ? window.prompt(`用 ${provider} 测试哪个模型？`, provider === 'anthropic' ? 'claude-sonnet-4-5' : '')
    : '';
  if (!model) return;
  try {
    const data = await api('/api/providers/test', { method: 'POST', body: { provider, model } });
    toast(`${provider} 连接成功：${String(data.text || '').slice(0, 80)}`);
  } catch (error) {
    toast(`${provider} 连接失败：${error.message}`, true);
  }
}

function providersSection() {
  const wrap = el('div', { class: 'settings-group' });
  wrap.append(el('div', { class: 'settings-head' },
    el('h2', {}, '供应商'),
    el('button', { class: 'ghost-btn', type: 'button', onclick: editProviders }, '编辑 JSON')));
  const hint = el('div', { class: 'hint-line' },
    `默认：${state.providersDefault || 'deepseek'} · 密钥只存环境变量名；支持 openai / anthropic / gemini / local`);
  wrap.append(hint);
  if (state.providers === null) {
    loadProvidersUI();
    wrap.append(el('div', { class: 'empty' }, '正在读取供应商…'));
    return wrap;
  }
  const list = el('div', { class: 'plugin-list' });
  for (const [id, provider] of Object.entries(state.providers)) {
    const keyOk = state.providerKeySet[id] !== false;
    list.append(el('div', { class: 'plugin-row' },
      el('div', { class: 'plugin-main' },
        el('div', { class: 'plugin-title' },
          el('span', {}, id),
          el('span', { class: 'chip' }, provider.kind || 'openai'),
          provider.allowNoKey ? el('span', { class: 'chip' }, '免 key') : null,
          el('span', { class: 'chip', 'data-tone': keyOk ? undefined : 'warn' }, keyOk ? 'key 已设置' : 'key 未设置')),
        el('div', { class: 'hint-line' }, `${provider.baseUrl || ''}${provider.apiKeyEnv ? ` · ${provider.apiKeyEnv}` : ''}`)),
      el('button', { class: 'ghost-btn', type: 'button', onclick: () => testProvider(id) }, '测试')));
  }
  wrap.append(list);
  return wrap;
}

async function startExternalConsole() {
  const backend = document.getElementById('external-console-backend')?.value ?? '';
  const prompt = document.getElementById('external-console-prompt')?.value ?? '';
  const allowNetwork = Boolean(document.getElementById('external-console-network')?.checked);
  const allowWrite = Boolean(document.getElementById('external-console-write')?.checked);
  const interactive = Boolean(document.getElementById('external-console-interactive')?.checked);
  if (!backend || !prompt.trim()) {
    toast('先选后端并输入任务', true);
    return;
  }
  try {
    const data = await api('/api/external/console', {
      method: 'POST',
      body: { backend, prompt, allowNetwork, allowWrite, interactive },
    });
    const run = data.run;
    state.externalConsole = {
      runId: run.id,
      text: run.text || '',
      status: 'running',
      error: '',
      es: null,
      history: state.externalConsole.history,
      interactive: Boolean(run.interactive),
      available: true,
    };
    attachConsoleStream(run.id);
    renderMain();
  } catch (error) {
    toast(error.message, true);
  }
}

function attachConsoleStream(runId) {
  if (state.externalConsole.es) state.externalConsole.es.close();
  const es = new EventSource(withToken(`/api/external/console/${runId}/stream`));
  state.externalConsole.es = es;
  es.addEventListener('snapshot', (event) => {
    const data = JSON.parse(event.data);
    if (!data.run) return;
    state.externalConsole.text = data.run.text || '';
    state.externalConsole.status = data.run.status;
    state.externalConsole.error = data.run.error || '';
    state.externalConsole.interactive = Boolean(data.run.interactive);
    state.externalConsole.stdinOpen = data.run.stdinOpen;
    const output = document.getElementById('external-console-output');
    if (output) output.textContent = state.externalConsole.text;
    if (data.run.status !== 'running') finishConsoleStream();
  });
  es.addEventListener('text', (event) => {
    const data = JSON.parse(event.data);
    if (typeof data.text !== 'string') return;
    state.externalConsole.text += data.text;
    const output = document.getElementById('external-console-output');
    if (output) {
      output.textContent += data.text;
      output.scrollTop = output.scrollHeight;
    }
  });
  es.addEventListener('status', (event) => {
    const data = JSON.parse(event.data);
    if (!data.run) return;
    state.externalConsole.status = data.run.status;
    state.externalConsole.error = data.run.error || '';
    state.externalConsole.text = data.run.text || state.externalConsole.text;
    if (data.run.status !== 'running') finishConsoleStream();
  });
  es.onerror = () => {
    if (state.externalConsole.status === 'running') return;
    finishConsoleStream();
  };
}

function finishConsoleStream() {
  if (state.externalConsole.es) {
    state.externalConsole.es.close();
    state.externalConsole.es = null;
  }
  renderMain();
}

async function stopExternalConsole() {
  if (!state.externalConsole.runId) return;
  try {
    await api(`/api/external/console/${encodeURIComponent(state.externalConsole.runId)}/stop`, { method: 'POST' });
  } catch (error) {
    toast(error.message, true);
  }
}

async function sendConsoleInput() {
  const field = document.getElementById('external-console-input');
  const text = field?.value ?? '';
  if (!text.trim() || !state.externalConsole.runId) return;
  try {
    await api(`/api/external/console/${encodeURIComponent(state.externalConsole.runId)}/input`, {
      method: 'POST',
      body: { text },
    });
    field.value = '';
  } catch (error) {
    toast(error.message, true);
  }
}

async function closeConsoleInput() {
  if (!state.externalConsole.runId) return;
  try {
    await api(`/api/external/console/${encodeURIComponent(state.externalConsole.runId)}/close-input`, { method: 'POST' });
    state.externalConsole.stdinOpen = false;
    renderMain();
  } catch (error) {
    toast(error.message, true);
  }
}

async function loadConsoleHistory() {
  try {
    const data = await api('/api/external/console');
    state.externalConsole.history = data.runs || [];
    state.externalConsole.available = true;
  } catch {
    state.externalConsole.history = [];
    state.externalConsole.available = false;
  }
  renderMain();
}

async function viewConsoleRun(runId) {
  try {
    const data = await api(`/api/external/console/${encodeURIComponent(runId)}`);
    const run = data.run;
    if (state.externalConsole.es) {
      state.externalConsole.es.close();
      state.externalConsole.es = null;
    }
    state.externalConsole.runId = run.id;
    state.externalConsole.text = run.text || '';
    state.externalConsole.status = run.status;
    state.externalConsole.error = run.error || '';
    state.externalConsole.interactive = Boolean(run.interactive);
    state.externalConsole.stdinOpen = run.stdinOpen;
    if (run.status === 'running') attachConsoleStream(run.id);
    else renderMain();
  } catch (error) {
    toast(error.message, true);
  }
}

function externalConsoleSection() {
  const wrap = el('div', { class: 'settings-group' });
  wrap.append(el('div', { class: 'settings-head' },
    el('h2', {}, '外部 CLI 控制台'),
    el('span', { class: 'hint-line' }, '在应用内运行 Codex/Claude 等命令；输出实时回传，可停止')));
  if (state.externalConsole.available === null) {
    loadConsoleHistory();
    wrap.append(el('div', { class: 'empty' }, '正在检查外部 CLI 插件…'));
    return wrap;
  }
  if (state.externalConsole.available === false) {
    wrap.append(el('div', { class: 'hint-line' }, '外部 CLI 未启用：在「插件」页启用 agent-router（需要重启服务）。'));
    return wrap;
  }
  const backends = (state.agentBackends || []).filter((item) => item.available !== false);
  const selected = state.externalConsole.backend || backends[0]?.id || '';
  const select = el('select', {
    class: 'question-input',
    id: 'external-console-backend',
    onchange: (event) => { state.externalConsole.backend = event.target.value; },
  },
    ...backends.map((item) => el('option', {
      value: item.id,
      selected: item.id === selected ? 'selected' : null,
    }, `${item.title || item.id}${item.network === 'host' ? ' · 联网' : ''}`)));
  const prompt = el('textarea', {
    class: 'question-input',
    id: 'external-console-prompt',
    placeholder: '给外部 CLI 的任务，例如：修复 src/foo.ts 的测试失败',
  });
  const network = el('input', { type: 'checkbox', id: 'external-console-network', checked: '1' });
  const write = el('input', { type: 'checkbox', id: 'external-console-write' });
  const interactive = el('input', { type: 'checkbox', id: 'external-console-interactive' });
  const running = state.externalConsole.status === 'running';
  const canInput = running && state.externalConsole.interactive && state.externalConsole.stdinOpen !== false;
  const inputRow = el('div', { class: 'settings-inline' },
    el('input', {
      class: 'question-input',
      id: 'external-console-input',
      placeholder: '向 CLI stdin 发送一行（回车发送）',
      onkeydown: (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          void sendConsoleInput();
        }
      },
    }),
    el('button', { class: 'send-btn', type: 'button', onclick: sendConsoleInput }, '发送'),
    el('button', { class: 'ghost-btn', type: 'button', onclick: closeConsoleInput }, '关闭 stdin'));
  wrap.append(
    el('div', { class: 'form-row' }, select),
    el('div', { class: 'form-row' }, prompt),
    el('div', { class: 'settings-inline' },
      el('label', { class: 'hint-line' }, network, ' 允许联网（外部 CLI 需要访问自己的 API）'),
      el('label', { class: 'hint-line' }, write, ' 允许写工作区'),
      el('label', { class: 'hint-line' }, interactive, ' 交互式 stdin')),
    el('div', { class: 'settings-inline' },
      el('button', { class: 'send-btn', type: 'button', disabled: running ? 'disabled' : null, onclick: startExternalConsole }, '启动'),
      el('button', { class: 'ghost-btn', type: 'button', disabled: running ? null : 'disabled', onclick: stopExternalConsole }, '停止')),
    el('div', { class: 'hint-line' }, `状态：${state.externalConsole.status}${state.externalConsole.error ? ` · ${state.externalConsole.error}` : ''}`),
    canInput ? inputRow : null,
    el('pre', {
      id: 'external-console-output',
      class: 'snapshot-diff-col',
      style: 'max-height:320px;overflow:auto;white-space:pre-wrap;',
    }, state.externalConsole.text),
  );
  if (state.externalConsole.history === null) {
    loadConsoleHistory();
  } else if (state.externalConsole.history.length > 0) {
    const history = el('div', { class: 'plugin-list' });
    for (const run of state.externalConsole.history.slice(0, 8)) {
      history.append(el('div', { class: 'plugin-row' },
        el('div', { class: 'plugin-main' },
          el('div', { class: 'plugin-title' }, el('span', {}, `${run.backend} · ${run.status}`)),
          el('div', { class: 'hint-line' }, `${new Date(run.startedAt).toLocaleString()} · ${run.prompt.slice(0, 80)}`)),
        el('button', { class: 'ghost-btn', type: 'button', onclick: () => viewConsoleRun(run.id) }, '查看')));
    }
    wrap.append(el('div', { class: 'settings-head' }, el('h2', {}, '最近运行')), history);
  }
  return wrap;
}

async function loadPty() {
  try {
    const data = await api('/api/external/pty');
    state.pty.available = true;
    state.pty.runs = data.runs || [];
  } catch {
    state.pty.available = false;
  }
  renderMain();
}

function ptyStripAnsi(text) {
  return String(text)
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][A-Za-z0-9]/g, '');
}

function attachPtyStream(runId) {
  if (state.pty.es) state.pty.es.close();
  const es = new EventSource(withToken(`/api/external/pty/${runId}/stream`));
  state.pty.es = es;
  es.addEventListener('snapshot', (event) => {
    const data = JSON.parse(event.data);
    if (!data.run) return;
    state.pty.raw = data.run.output || '';
    state.pty.text = data.run.text || '';
    state.pty.status = data.run.status;
    state.pty.error = data.run.error || '';
    if (state.pty.term) {
      state.pty.term.reset();
      state.pty.term.write(state.pty.raw);
    } else {
      const output = document.getElementById('pty-output');
      if (output) output.textContent = state.pty.text;
    }
    if (data.run.status !== 'running') finishPtyStream();
  });
  es.addEventListener('data', (event) => {
    const data = JSON.parse(event.data);
    const raw = typeof data.data === 'string' ? data.data : '';
    const clean = typeof data.text === 'string' ? data.text : ptyStripAnsi(raw);
    state.pty.raw += raw;
    state.pty.text += clean;
    if (state.pty.term) {
      state.pty.term.write(raw);
    } else {
      const output = document.getElementById('pty-output');
      if (output) {
        output.textContent = state.pty.text;
        output.scrollTop = output.scrollHeight;
      }
    }
  });
  es.addEventListener('status', (event) => {
    const data = JSON.parse(event.data);
    if (!data.run) return;
    state.pty.status = data.run.status;
    state.pty.error = data.run.error || '';
    state.pty.text = data.run.text || state.pty.text;
    if (data.run.status !== 'running') finishPtyStream();
  });
}

function finishPtyStream() {
  if (state.pty.es) {
    state.pty.es.close();
    state.pty.es = null;
  }
  renderMain();
}

async function startPty() {
  const backend = document.getElementById('pty-backend')?.value ?? '';
  const prompt = document.getElementById('pty-prompt')?.value ?? '';
  const allowNetwork = Boolean(document.getElementById('pty-network')?.checked);
  const allowWrite = Boolean(document.getElementById('pty-write')?.checked);
  if (!backend) {
    toast('先选后端', true);
    return;
  }
  if (!window.confirm(`以伪终端启动 ${backend}？\n联网：${allowNetwork ? '是' : '否'} · 写工作区：${allowWrite ? '是' : '否'}`)) return;
  try {
    if (state.pty.term) {
      state.pty.term.dispose();
      state.pty.term = null;
      state.pty.fit = null;
    }
    const data = await api('/api/external/pty', {
      method: 'POST',
      body: { backend, prompt, allowNetwork, allowWrite, confirm: true, cols: 120, rows: 30 },
    });
    const run = data.run;
    state.pty.runId = run.id;
    state.pty.text = '';
    state.pty.raw = '';
    state.pty.status = run.status;
    state.pty.error = '';
    attachPtyStream(run.id);
    renderMain();
  } catch (error) {
    toast(error.message, true);
  }
}

let ptyResizeTimer = null;

function ensurePtyTerminal() {
  if (!window.Terminal) return null;
  const container = document.getElementById('pty-terminal');
  if (!container) return state.pty.term;
  if (!state.pty.term) {
    const theme = {
      background: '#00000000',
      foreground: '#d8dee9',
      cursor: '#88c0d0',
      selectionBackground: '#4c566a66',
      black: '#3b4252', red: '#bf616a', green: '#a3be8c', yellow: '#ebcb8b',
      blue: '#81a1c1', magenta: '#b48ead', cyan: '#88c0d0', white: '#e5e9f0',
    };
    const term = new window.Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: 'Consolas, "Cascadia Mono", monospace',
      allowTransparency: true,
      theme,
      scrollback: 5000,
    });
    const Fit = window.FitAddon?.FitAddon || window.FitAddon;
    const fit = Fit ? new Fit() : null;
    if (fit) term.loadAddon(fit);
    term.open(container);
    if (state.pty.raw) term.write(state.pty.raw);
    try { fit?.fit(); } catch {}
    term.onData((data) => {
      if (!state.pty.runId || state.pty.status !== 'running') return;
      void api(`/api/external/pty/${encodeURIComponent(state.pty.runId)}/input`, {
        method: 'POST',
        body: { data },
      }).catch(() => {});
    });
    term.onResize(({ cols, rows }) => {
      if (!state.pty.runId || state.pty.status !== 'running') return;
      clearTimeout(ptyResizeTimer);
      ptyResizeTimer = setTimeout(() => {
        void api(`/api/external/pty/${encodeURIComponent(state.pty.runId)}/resize`, {
          method: 'POST',
          body: { cols, rows },
        }).catch(() => {});
      }, 120);
    });
    state.pty.term = term;
    state.pty.fit = fit;
    setTimeout(() => { try { fit?.fit(); } catch {} }, 30);
  } else {
    if (state.pty.term.element && state.pty.term.element.parentElement !== container) {
      container.append(state.pty.term.element);
    }
    setTimeout(() => { try { state.pty.fit?.fit(); } catch {} }, 0);
  }
  return state.pty.term;
}

async function sendPtyInput() {
  const field = document.getElementById('pty-input');
  if (!field?.value || !state.pty.runId) return;
  const text = field.value;
  field.value = '';
  try {
    await api(`/api/external/pty/${encodeURIComponent(state.pty.runId)}/input`, {
      method: 'POST',
      body: { data: `${text}\r` },
    });
  } catch (error) {
    toast(error.message, true);
  }
}

async function stopPty() {
  if (!state.pty.runId) return;
  try {
    await api(`/api/external/pty/${encodeURIComponent(state.pty.runId)}/stop`, { method: 'POST' });
  } catch (error) {
    toast(error.message, true);
  }
}

function ptySection() {
  const wrap = el('div', { class: 'settings-group' });
  if (state.pty.available === null) {
    loadPty();
    return wrap;
  }
  if (state.pty.available === false) {
    wrap.append(el('div', { class: 'hint-line' }, 'PTY 终端未启用：在「插件」页启用 external-console（需要 node-pty）。'));
    return wrap;
  }
  wrap.append(el('div', { class: 'settings-head' },
    el('h2', {}, '外部 CLI 终端（PTY）'),
    el('span', { class: 'hint-line' }, '伪终端；每次启动确认')));
  const backends = [
    { id: 'shell', title: '本地 Shell', network: undefined, available: true },
    ...(state.agentBackends || []).filter((item) => item.available !== false),
  ];
  const select = el('select', { class: 'question-input', id: 'pty-backend' },
    ...backends.map((item) => el('option', { value: item.id }, `${item.title || item.id}${item.network === 'host' ? ' · 联网' : ''}`)));
  const prompt = el('textarea', { class: 'question-input', id: 'pty-prompt', placeholder: '可选：作为 {prompt} 传给 CLI' });
  const network = el('input', { type: 'checkbox', id: 'pty-network', checked: '1' });
  const write = el('input', { type: 'checkbox', id: 'pty-write' });
  const running = state.pty.status === 'running';
  const terminalAvailable = Boolean(window.Terminal);
  const input = el('input', {
    class: 'question-input',
    id: 'pty-input',
    placeholder: '输入到终端（回车发送）',
    onkeydown: (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        void sendPtyInput();
      }
    },
  });
  const terminalBox = el('div', {
    id: 'pty-terminal',
    style: 'height:360px;border-radius:8px;overflow:hidden;background:rgba(0,0,0,.28);padding:4px;',
  });
  const fallback = el('pre', {
    id: 'pty-output',
    class: 'snapshot-diff-col',
    style: 'max-height:360px;overflow:auto;white-space:pre-wrap;background:rgba(0,0,0,.25);',
  }, state.pty.text);
  wrap.append(
    el('div', { class: 'form-row' }, select),
    el('div', { class: 'form-row' }, prompt),
    el('div', { class: 'settings-inline' },
      el('label', { class: 'hint-line' }, network, ' 允许联网'),
      el('label', { class: 'hint-line' }, write, ' 允许写工作区')),
    el('div', { class: 'settings-inline' },
      el('button', { class: 'send-btn', type: 'button', disabled: running ? 'disabled' : null, onclick: startPty }, '启动终端'),
      el('button', { class: 'ghost-btn', type: 'button', disabled: running ? null : 'disabled', onclick: stopPty }, '停止')),
    el('div', { class: 'hint-line' }, `状态：${state.pty.status}${state.pty.error ? ` · ${state.pty.error}` : ''}`),
    running && !terminalAvailable ? input : null,
    terminalAvailable ? terminalBox : fallback,
  );
  if (terminalAvailable) {
    setTimeout(() => ensurePtyTerminal(), 0);
  }
  return wrap;
}

function renderAppSettings() {
  const wrap = el('div', { class: 'panel settings-panel' });
  const inner = el('div', { class: 'panel-inner settings-inner' });
  wrap.append(inner);

  // 审批白名单：浏览器与桌面都能管理
  inner.append(approvalRulesSection());
  inner.append(snapshotsSection());
  if (I18N) {
    inner.append(settingsGroup(t('settings.language', '界面语言'), t('settings.languageHint', '切换后刷新页面生效'), [
      settingsRow(t('settings.language', '界面语言'), el('select', {
        onchange: (event) => {
          I18N.setLang(event.target.value);
          location.reload();
        },
      },
        el('option', { value: 'zh', selected: I18N.lang() !== 'en' ? 'selected' : null }, '中文'),
        el('option', { value: 'en', selected: I18N.lang() === 'en' ? 'selected' : null }, 'English'))),
    ]));
  }

  inner.append(providersSection());

  inner.append(settingsGroup('界面', '显示偏好', [
    settingsRow('渲染方式', el('select', {
      onchange: (event) => {
        localStorage.setItem('renderMode', event.target.value);
        renderMain();
      },
    }, ...[['markdown', 'Markdown'], ['text', '纯文本']].map(([value, label]) =>
      el('option', { value, selected: renderMode() === value ? '1' : null }, label))), '对话内容按 Markdown 或纯文本渲染'),
    settingsRow('高级信息', (() => {
      const box = el('input', { type: 'checkbox', checked: state.advancedInfo ? '1' : null });
      box.addEventListener('change', () => setAdvancedInfo(Boolean(box.checked)));
      return el('label', { class: 'hint-line' }, box, ' 显示路径、入口、配置文件名与诊断状态');
    })()),
  ]));

  if (!window.adm) {
    inner.append(el('div', { class: 'empty' }, '应用设置只在桌面端可用。浏览器里请在「Agent」页配置模型与工具。'));
    return wrap;
  }
  if (!state.desktopConfig) {
    loadDesktopSettings();
    inner.append(el('div', { class: 'empty' }, state.settingsError || '正在读取配置…'));
    return wrap;
  }

  const draft = state.desktopDraft;
  const versions = state.desktopVersions || {};

  inner.append(el('div', { class: 'settings-hero' },
    el('h1', {}, t('settings.title', '设置')),
    el('p', {}, t('settings.subtitle', '改完保存会重启 agent 服务；工作区里的会话与账本都不会丢。'))));

  inner.append(settingsGroup('应用模式', 'mini = 基础插件；标准 = 全部插件；个人 = 你保存的插件集', [
    settingsRow('运行模式', (() => {
      const select = el('select', {
        onchange: async (event) => {
          const mode = event.target.value;
          if (!window.confirm(`切换到 ${mode === 'mini' ? 'mini-harness' : mode === 'personal' ? '个人模式' : '标准模式'}？会重启 agent 服务。`)) {
            event.target.value = draft.appMode || 'standard';
            return;
          }
          await window.adm.setAppMode(mode);
        },
      }, ...[
        ['mini', 'mini-harness（基础插件）'],
        ['standard', '标准模式（全部插件）'],
        ['personal', '个人模式（我的插件集）'],
      ].map(([value, label]) => el('option', { value, selected: (draft.appMode || 'standard') === value ? '1' : null }, label)));
      return select;
    })(), '切换后只重启 agent 服务，应用窗口不退出'),
    settingsRow('个人插件集', el('div', { class: 'settings-inline' },
      el('button', { class: 'ghost-btn', onclick: async () => {
        try {
          await window.adm.savePersonalPlugins();
          toast('已保存当前插件集为个人模式');
        } catch (error) { toast(error && error.message ? error.message : String(error), true); }
      } }, '保存当前插件集')), '个人模式会恢复这份快照'),
  ]));

  inner.append(settingsGroup(t('settings.workspace', '工作区'), 'agent 的读写边界与数据落点', [
    settingsRow('工作区目录', el('div', { class: 'settings-inline' },
      settingsInput(draft.workspace, (value) => { draft.workspace = value; }),
      el('button', { class: 'ghost-btn', onclick: async () => {
        const picked = await window.adm.pickDirectory();
        if (picked) { draft.workspace = picked; renderMain(); }
      } }, '选择…'),
      el('button', { class: 'send-btn', onclick: async () => {
        if (!window.confirm(`切换到工作区？\n${draft.workspace}`)) return;
        try {
          await window.adm.switchWorkspace(draft.workspace);
        } catch (error) { toast(error && error.message ? error.message : String(error), true); }
      } }, '切换')), adv('读写边界与会话数据都落在这里')),
    settingsRow('端口', settingsInput(draft.port ?? 0, (value) => { draft.port = Number(value) || 0; }, { type: 'number' }), '0 = 自动分配'),
    adv(settingsRow('Node 运行时', settingsInput(draft.nodePath || '', (value) => { draft.nodePath = value; }, { placeholder: '留空 = 使用 App 自带的 runtime/node.exe' }), '仅在自带运行时不可用时才需要指定')),
  ]));

  inner.append(settingsGroup(t('settings.model', '模型'), '留空 API Key 时以离线 mock 模式运行', [
    settingsRow('API Key', settingsInput(draft.apiKey || '', (value) => { draft.apiKey = value; }, { type: 'password' }),
      draft.apiKey ? '会保存在本机配置里' : '当前为空：不联网，只验证界面与工具链路'),
    settingsRow('Base URL', settingsInput(draft.baseUrl || '', (value) => { draft.baseUrl = value; })),
    settingsRow('模型名', settingsInput(draft.model || '', (value) => { draft.model = value; }, { placeholder: '留空 = 用各模式 agent 里的 model' })),
  ]));

  inner.append(settingsGroup(t('settings.update', '更新'), '检查 latest.json，下载并通过 sha256 校验后覆盖安装', [
    settingsRow('更新源', settingsInput(draft.updateFeed || '', (value) => { draft.updateFeed = value; }, { placeholder: 'https://…/latest.json 或本地路径' }), '留空 = 不自动检查'),
    settingsRow('当前版本', el('div', { class: 'settings-kv' },
      el('span', {}, `v${versions.app || '0.1.0'}`),
      adv(el('span', {}, '安装包与更新清单由 desktop/tools/build.mjs 生成')))),
    settingsRow('操作', el('div', { class: 'settings-inline' },
      el('button', { class: 'ghost-btn', onclick: async () => {
        const result = await window.adm.checkUpdates();
        const labels = {
          current: '已是最新版本',
          disabled: '还没有配置更新源',
          installing: '正在安装更新',
          downloaded: '安装包已下载',
          declined: '已取消',
          error: '检查更新失败',
        };
        toast(labels[result && result.status] || '检查完成', Boolean(result && result.status === 'error'));
      } }, '检查更新'))),
  ]));

  inner.append(settingsGroup(t('settings.about', '关于'), '', [
    settingsRow('版本', el('div', { class: 'settings-kv' },
      el('span', {}, `v${versions.app || '0.1.0'}`),
      el('span', {}, `Electron ${versions.electron || '—'}`),
      el('span', {}, `Chromium ${versions.chrome || '—'}`),
      el('span', {}, `Node ${versions.node || '—'}`))),
    adv(settingsRow('工作区', el('div', { class: 'settings-kv' }, el('code', {}, versions.workspace || draft.workspace || '—')))),
    adv(settingsRow('工作区记录', el('div', { class: 'settings-kv' },
      el('code', {}, state.workspace ? state.workspace.id : '—'),
      el('span', {}, state.workspace ? state.workspace.path : '')), '会话 header 按这个 id 归属；换工作区请用 --workspace 重启')),
    settingsRow('操作', el('div', { class: 'settings-inline' },
      el('button', { class: 'ghost-btn', onclick: () => desktopCall('openWorkspace') }, '打开工作区'),
      el('button', { class: 'ghost-btn', onclick: () => desktopCall('openLog') }, '打开日志'),
      el('button', { class: 'ghost-btn', onclick: () => desktopCall('about') }, '关于'))),
  ]));

  inner.append(el('div', { class: 'settings-actions' },
    el('button', { class: 'ghost-btn', onclick: () => { state.desktopConfig = null; state.desktopDraft = null; renderMain(); } }, '重新读取'),
    el('span', { class: 'spacer' }),
    el('button', { class: 'send-btn', onclick: saveDesktopSettings }, '保存并重启')));

  return wrap;
}



async function boot() {
  state.view = viewFromPath();
  try {
    state.pinnedSessions = JSON.parse(localStorage.getItem('mh.pinnedSessions') || '[]');
    state.sessionRenames = JSON.parse(localStorage.getItem('mh.sessionRenames') || '{}');
  } catch { /* 旧格式忽略 */ }
  if (DESKTOP) installTitlebar();
  // 背景图：桌面端走 adm-asset://；浏览器走本地 /assets/background.png
  const backgroundUrl = DESKTOP && typeof window.adm?.assetUrl === 'function'
    ? window.adm.assetUrl('background.png')
    : '/assets/background.png';
  document.documentElement?.style?.setProperty?.('--mh-bg-image', `url("${backgroundUrl}")`);
  // 窄屏默认收起侧栏（DSH 的规则：<1024 自动收），否则三栏挤成一团
  if (window.innerWidth && window.innerWidth <= 1024) {
    state.collapsed = true;
    $('#frame').dataset.sidebar = 'collapsed';
  }
  try {
    const [catalog, env, modes, workspace] = await Promise.all([
      api('/api/tool-catalog'),
      api('/api/env'),
      api('/api/modes').catch(() => ({ modes: [], defaultMode: 'standard', models: [], defaultModel: '' })),
      api('/api/workspace').catch(() => ({ workspace: null })),
    ]);
    state.catalog = catalog.tools;
    state.mcpTools = catalog.mcp || [];
    state.mcpSuggestions = catalog.suggestions || [];
    state.env = env;
    state.modes = modes.modes || [];
    state.defaultMode = modes.defaultMode || 'standard';
    state.newMode = state.defaultMode;
    state.models = modes.models || (modes.defaultModel ? [modes.defaultModel] : []);
    state.defaultModel = modes.defaultModel || state.models[0] || '';
    state.workspace = workspace.workspace || null;
  } catch { /* 服务未就绪 */ }
  try {
    const p = await api('/api/plugins');
    state.plugins = p.plugins || [];
    state.pluginRoot = p.root || '';
    const external = state.plugins.find((plugin) => plugin.id === 'external-console');
    state.pty.available = Boolean(external && external.enabled && external.state === 'loaded');
    const router = state.plugins.find((plugin) => plugin.id === 'agent-router');
    state.externalConsole.available = Boolean(router && router.enabled && router.state === 'loaded');
  } catch { /* 插件管理不可用 */ }
  try {
    const a = await api('/api/agents');
    state.agents = a.agents || {};
    state.agentsPath = a.path || '';
    state.agentBackends = a.backends || [];
  } catch { /* agent 配置不可用 */ }
  try {
    const prefs = await api('/api/session-prefs');
    if (Array.isArray(prefs.pinned)) state.pinnedSessions = prefs.pinned;
    if (prefs.renames && typeof prefs.renames === 'object') state.sessionRenames = prefs.renames;
  } catch { /* 旧本地副本 */ }
  try { await loadSessions(); } catch { /* 忽略 */ }
  try { await loadApprovalRules(); } catch { /* 服务未就绪 */ }
  try { await loadMemory(); } catch { /* 记忆插件未启用 */ }
  try { await loadGraphs(); } catch { /* 忽略 */ }
  try { await loadRuns(); } catch { /* 忽略 */ }
  render();
  applyViewport();
  if (state.view === 'graph' && !state.graph && state.graphs[0]) {
    // 直接打开 /graph 时载入最近的任务图，而不是先给一屏空白
    try { await loadGraph(state.graphs[0].path); } catch { /* 忽略坏图 */ }
  }
  if (state.view === 'chat') {
    const first = state.sessions[0];
    if (first) openSession(first.id);
  }
}

document.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'b') {
    event.preventDefault();
    toggleSidebar();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key === ',') {
    event.preventDefault();
    go('settings');
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    openPalette();
    return;
  }
  if (DESKTOP && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'n') {
    event.preventDefault();
    newSession();
    return;
  }
  if (event.key === 'Escape') {
    closeMenu();
    if (state.palette) closePalette();
    closeRight();
  }
});

document.querySelector('#scrim')?.addEventListener('click', () => {
  state.collapsed = true;
  $('#frame').dataset.sidebar = 'collapsed';
  applyViewport();
});

window.addEventListener('resize', applyViewport);

boot();


