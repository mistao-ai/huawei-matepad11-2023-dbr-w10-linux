请将自行准备的华为 SM8250 签名二进制放到当前目录（firmware/），然后运行：
  ../scripts/00_check_env.sh

所需文件与已验证 SHA-256 校验值：

1. dbyprog_emmc_firehose（社区有两个已验证的合法官方签名版本，任选其一即可）
   - 版本 A（DBR-W00 实测）：697,648 字节，SHA-256：a0e08a0a26b1356e04fb3b3097c70237a2e3e0861dbd1a99cafbab4f5adc7c9d
   - 版本 B（DBY-W09 实测）：697,840 字节，SHA-256：a7c79dc1df847dacfb797d488f48d8655b8a2ed654f79b15293dcec68f8ac9d6
   - 用途：华为 SM8250 EDL 9008 Firehose Loader（只读探测与备份必选，无法自行编译生成）

2. abl_hw865870unlock.elf
   - 大小：602,112 字节
   - SHA-256：552e96d2565627563b7f2b072f720efd048abdf11fa050959aec55e7d3f0b79d
   - 用途：DBY-W09/SM8250 解锁版 ABL（仅在完成 9008 全量备份后、决定解锁时才需要）
   - 说明：放入后可运行 ../scripts/02_prepare_unlock_abl.sh 自动零填充生成 4 MB 的 abl-unlock-4m.img
     （期望 SHA-256：b39de91b88ef13db83892cd2e8dc4b914f7f9ed86954039fb1f64fbbf8460011）

⚠️ 安全提示：
- 切勿使用 SHA-256 不一致或来源不明的同名文件。
- 不要放回原厂固件包里提取的“上锁版 ABL”误当成解锁 ABL。
