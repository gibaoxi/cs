import subprocess
import sys

def run_command(command):
    try:
        # 执行命令并实时打印输出
        result = subprocess.run(command, shell=True, check=True, text=True)
        return True
    except subprocess.CalledProcessError as e:
        print(f"❌ 执行失败: {command}\n错误信息: {e}")
        return False

def quick_push():
    # 1. 获取提交信息（如果有参数则使用参数，否则默认为 'update'）
    commit_message = sys.argv[1] if len(sys.argv) > 1 else "update"

    commands = [
        "git add .",
        f'git commit -m "{commit_message}"',
        "git push"
    ]

    print("🚀 开始自动推送...")
    
    for cmd in commands:
        print(f"正在执行: {cmd}")
        if not run_command(cmd):
            print("🛑 流程中断！")
            break
    else:
        print("✅ 全部完成！代码已成功上云。")

if __name__ == "__main__":
    quick_push()