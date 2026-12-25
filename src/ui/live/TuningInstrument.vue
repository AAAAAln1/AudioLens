<script setup lang="ts">
import { computed } from "vue";
import { dictionary, type Patch } from "../../core/live/parameters";

const props = defineProps<{ index: number; params: Patch }>();
// 表盘表示参数设定值。关闭处理时不生成假电平或模拟波形。
function angle(id: string) {
  const { min, max } = dictionary.get(id)!;
  return -120 + (240 * (props.params[id]! - min)) / (max - min);
}
const curve = computed(() => {
  const count = props.params.graphic31 ? 31 : 10;
  return Array.from({ length: count }, (_, i) => ({
    x: 17 + (72 * i) / (count - 1),
    y: 37 - (props.params[`g${count}.${i}`] ?? 0) * 1.5,
  }));
});
const switches = ["hpfOn", "gateOn", "essOn"];
</script>

<template>
  <svg class="instrument" viewBox="0 0 128 84" shape-rendering="crispEdges" aria-hidden="true">
    <path fill="#080a21" d="M8 74H120V77H111V79H17V77H8Z" />
    <!-- 耳机和输入旋钮 -->
    <g v-if="index === 0">
      <path fill="none" stroke="#070922" stroke-width="5" d="M39 65V73H47V77H66V73H76V67" />
      <path fill="none" stroke="#9c9be8" stroke-width="2" d="M39 65V73H47V77H66V73H76V67" />
      <path fill="#080923" d="M15 47V29H19V21H24V15H31V10H41V6H68V10H78V15H85V21H90V29H94V52H80V32H76V25H70V21H62V19H47V21H39V25H33V32H29V49Z" />
      <path fill="#545792" d="M18 46V29H22V22H27V16H34V12H42V9H67V12H76V16H82V22H87V29H91V46H83V31H79V24H73V20H65V16H44V20H36V24H30V31H26V46Z" />
      <path fill="#d5d6ff" d="M18 37V29H22V22H27V16H34V12H42V9H67V12H76V16H82V22H79V19H72V15H64V13H44V15H36V19H29V24H25V31H21V37Z" />
      <path fill="#ffad72" d="M24 26H28V32H24ZM81 26H85V32H81Z" />
      <g v-for="side in [0, 1]" :key="side" :transform="side ? 'translate(109 0) scale(-1 1)' : ''">
        <path fill="#060822" d="M11 43H15V38H24V34H30V31H41V35H45V65H41V70H29V67H23V63H15V59H11Z" />
        <path fill="#6567a8" d="M14 45H18V41H24V61H18V57H14Z" />
        <path fill="#b0b8ff" d="M14 45H18V41H24V44H19V48H14Z" />
        <path fill="#2a2d59" d="M27 38H33V34H39V37H42V63H39V67H33V64H27Z" />
        <path fill="#73e5ed" d="M27 39H30V62H27ZM32 35H39V38H32Z" />
        <path fill="#9389d0" d="M37 41H40V57H37Z" />
      </g>
      <g transform="translate(92 55)">
        <circle r="23" fill="#080922" /><circle r="20" fill="#454678" />
        <g v-for="i in 13" :key="i" :transform="`rotate(${i * 20 - 140})`">
          <path fill="#ffc38d" d="M-1 -19H1V-16H-1Z" />
        </g>
        <circle r="14" fill="#090c29" /><circle cy="-1" r="11" fill="#8484ce" />
        <circle cy="-2" r="9" fill="#292b55" />
        <path v-if="params['input.gainDb'] !== undefined" :transform="`rotate(${angle('input.gainDb')})`" fill="#ffac70" d="M-2 -13H2V-3H-2Z" />
      </g>
    </g>
    <!-- 十段 / 三十一段均衡器显示屏 -->
    <g v-else-if="index === 1">
      <path fill="#070920" d="M5 18H10V12H118V18H123V69H117V76H102V72H26V76H11V69H5Z" />
      <path fill="#4b4b86" d="M8 19H13V15H115V19H120V66H115V69H13V66H8Z" />
      <path fill="#a7aff4" d="M12 15H116V18H12ZM8 19H11V56H8Z" />
      <path fill="#101433" d="M13 21H94V56H13Z" stroke="#090a20" stroke-width="3" />
      <g :opacity="params.eqOff ? 0.4 : 1">
        <path v-for="i in 9" :key="i" :d="`M${i * 8 + 13} 21v34`" stroke="#263459" />
        <path d="M14 27H93M14 47H93" stroke="#344568" />
        <polyline :points="curve.map(({ x, y }) => `${x},${y}`).join(' ')" fill="none" stroke="#67ebee" stroke-width="2" />
        <rect v-for="({ x, y }, i) in curve" :key="i" :x="x - 1.5" :y="y - 2" width="3" height="4" fill="#dcfffa" />
      </g>
      <g v-for="y in [29, 48]" :key="y" :transform="`translate(107 ${y})`">
        <circle r="8" fill="#090c28" /><circle cy="-1" r="5" fill="#9c9adb" />
        <path d="M0 -1V-6" stroke="#252443" stroke-width="2" />
      </g>
      <path d="M14 60H94V66H14Z" fill="#121535" />
      <path v-for="i in 10" :key="i" :d="`M${8 * i + 8} 61h5v3h-5Z`" fill="#8793cc" />
      <path fill="#ffac70" d="M100 60H115V65H100Z" />
    </g>
    <!-- 参数均衡的八个增益位置，未启用时保留机械刻度 -->
    <g v-else-if="index === 2">
      <path fill="#07081f" d="M9 14H13V10H115V14H119V72H114V76H14V72H9Z" />
      <path fill="#45477d" d="M12 16H16V13H112V16H116V67H12Z" />
      <path fill="#a4aff0" d="M15 13H113V16H15ZM12 17H14V64H12Z" />
      <path fill="#252850" d="M15 17H113V65H15ZM12 68H116V72H12Z" />
      <g v-for="i in 8" :key="i" :transform="`translate(${22 + 12 * (i - 1)} 0)`">
        <circle cy="25" r="5" fill="#090b24" /><circle cy="24" r="3" fill="#a8addf" />
        <path d="M0 21v3" stroke="#303359" stroke-width="1.5" />
        <path fill="#080c25" d="M-1 32H2V58H-1Z" />
        <path stroke="#7072ac" d="M-5 33h2m-2 6h2m-2 6h2m-2 6h2m-2 6h2" />
        <g :transform="`translate(0 ${45 - (params[`p${i - 1}.db`] ?? 0)})`">
          <path fill="#080920" d="M-5 -4H5V5H-5Z" />
          <path :fill="params[`p${i - 1}.on`] && !params.peOff ? '#71ebeb' : '#fcaa75'" d="M-4 -3H4V3H-4Z" />
          <path stroke="#fff3dc" d="M-4 -1H4" />
        </g>
        <path :fill="params[`p${i - 1}.on`] && !params.peOff ? '#71ebeb' : '#63689e'" d="M-3 60H3V63H-3Z" />
      </g>
    </g>
    <!-- 话筒、防护盾和三枚处理指示灯 -->
    <g v-else-if="index === 3">
      <path fill="#080921" d="M29 16H34V10H41V7H59V10H66V16H71V46H66V52H60V55H40V52H34V46H29Z" />
      <path fill="#7877b7" d="M32 18H37V13H43V10H57V13H63V18H68V44H63V49H58V52H42V49H37V44H32Z" />
      <path fill="#e0dbff" d="M32 18H37V13H43V10H57V13H43V16H38V21H35V40H32Z" />
      <path v-for="i in 5" :key="i" :d="`M38 ${15 + i * 5}h24`" stroke="#272953" stroke-width="2.5" stroke-dasharray="4 2" />
      <path fill="#070821" d="M18 31H28V48H32V53H39V57H61V53H68V48H72V31H82V50H78V56H73V61H66V65H55V70H67V77H33V70H45V65H34V61H27V56H22V50H18Z" />
      <path d="M23 33V48H27V54H33V58H39V61H62V58H69V54H74V48H77V33M50 62V73H36M50 73H64" stroke="#9497d4" stroke-width="4" fill="none" />
      <path fill="#ffab70" d="M19 32H27V40H19ZM73 32H81V40H73Z" />
      <g v-for="(id, i) in switches" :key="id">
        <rect :x="85 + 9 * i" y="19" width="6" height="4" :fill="params[id] ? '#69eef4' : '#666a9b'" />
      </g>
      <path fill="#0d102d" d="M89 27H96V30H105V33H115V56H111V63H105V69H99V73H94V76H88V73H82V69H76V63H71V56H67V33H77V30H86V27Z" />
      <path fill="#75dcf5" d="M87 31H95V34H104V37H111V55H107V61H102V66H96V70H92V73H90V70H85V66H79V61H74V55H71V37H78V34H87Z" />
      <path fill="#29446b" d="M87 35H95V38H103V41H107V54H103V60H98V64H93V67H89V64H84V60H79V54H75V41H79V38H87Z" />
      <path d="M81 51H85V46H88V55H91V42H94V58H97V48H100V51H102" fill="none" stroke="#a4fcff" stroke-width="2" />
    </g>
    <!-- 指针标记压缩阈值，关闭时停靠在左端 -->
    <g v-else-if="index === 4">
      <path fill="#070820" d="M10 17H16V11H112V17H118V70H112V75H16V70H10Z" />
      <path fill="#4d4c84" d="M13 19H18V14H110V19H115V66H13Z" />
      <path fill="#b4b9ef" d="M18 14H110V17H18ZM13 19H16V61H13Z" />
      <path fill="#0c1028" d="M20 19H108V54H20Z" />
      <path fill="#ffbe81" d="M23 22H105V51H23Z" /><path fill="#ffe2ab" d="M23 25H105V48H23Z" />
      <g v-for="i in 21" :key="i" :transform="`rotate(${(i - 11) * 4} 64 79)`">
        <path :d="`M64 26v${(i - 1) % 5 ? 3 : 6}`" :stroke="i > 16 ? '#c64948' : '#5a3d4c'" stroke-width="1.5" />
      </g>
      <path :transform="`rotate(${params.compOn ? 2 * (params.threshold ?? -30) + 60 : -60} 64 50)`" d="M63 50V27H65V50Z" fill="#bb373c" />
      <path d="M58 51V47H61V44H67V47H70V51Z" fill="#32223a" />
      <path fill="#10122f" d="M13 57H115V71H13Z" />
      <path :fill="params.compOn ? '#6ae9ed' : '#7578ac'" d="M21 61H36V66H21Z" />
      <path v-for="i in 9" :key="i" :d="`M${42 + i * 4} 60v7`" stroke="#5a608c" stroke-width="2" />
      <circle v-for="x in [91,104]" :key="x" :cx="x" cy="64" r="4" fill="#afb5e0" />
    </g>
    <!-- 左右扬声器间的定位标记跟随声像 -->
    <g v-else>
      <g v-for="x in [6, 82]" :key="x" :transform="`translate(${x} 12)`">
        <path fill="#090921" d="M0 4H4V0H36V4H40V60H36V64H4V60H0Z" />
        <path fill="#56588d" d="M3 6H6V3H34V6H37V59H3Z" />
        <path fill="#a7afe0" d="M6 3H34V6H6ZM3 6H6V56H3Z" />
        <path fill="#202349" d="M7 7H34V56H7Z" />
        <circle cx="20" cy="16" r="7" fill="#080a20" /><circle cx="20" cy="16" r="4" fill="#a4aadd" />
        <circle cx="20" cy="38" r="15" fill="#080b23" /><circle cx="20" cy="38" r="12" fill="#535b91" />
        <circle cx="20" cy="38" r="9" fill="#24284b" /><circle cx="20" cy="38" r="5" :fill="params.mute ? '#797daa' : '#ffad73'" />
        <path fill="#ffe2b6" d="M18 34H22V36H18Z" />
      </g>
      <path stroke="#8087b9" stroke-width="2" d="M47 43H81M49 50V54M64 50V57M79 50V54" />
      <path d="M-4 39H4V47H-4Z" :transform="`translate(${64 + 14 * (params.pan ?? 0)} 0)`" fill="#71ecff" />
      <path d="M50 25V31H55M73 31V25H78V28H73M76 28L79 31" stroke="#d5dcff" stroke-width="2" fill="none" />
    </g>
  </svg>
</template>

<style scoped>
.instrument {
  display: block;
  width: 100%;
  height: 100%;
  overflow: visible;
}
</style>
