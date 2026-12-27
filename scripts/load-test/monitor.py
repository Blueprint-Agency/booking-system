# Samples the host every 2 s for <seconds>, and pauses the API under test if
# prod's health check suffers or the host runs short of memory.
import subprocess, sys, time, urllib.request


def sh(command):
    return subprocess.getoutput(command).strip()


ids = {name: sh("docker inspect -f '{{.Id}}' " + name) for name in ("bench-be", "bench-db")}
prod_ip = sh("docker inspect -f '{{(index .NetworkSettings.Networks \"proxy\").IPAddress}}' booking-be-prod")


def cgroup(container, file):
    return open(f"/sys/fs/cgroup/system.slice/docker-{container}.scope/{file}").read()


def usage(container):
    try:
        return int(cgroup(container, "cpu.stat").split()[1])
    except OSError:
        return 0


def memory(container):
    try:
        return int(cgroup(container, "memory.current")) // 1048576
    except OSError:
        return 0


def host_cpu():
    return [int(x) for x in open("/proc/stat").readline().split()[1:9]]


def available_mb():
    for line in open("/proc/meminfo"):
        if line.startswith("MemAvailable"):
            return int(line.split()[1]) // 1024


def prod_health_ms():
    start = time.time()
    try:
        ok = urllib.request.urlopen(f"http://{prod_ip}:4000/health", timeout=5).status == 200
    except Exception:
        ok = False
    return (time.time() - start) * 1000 if ok else None


def sample():
    return host_cpu(), {name: usage(i) for name, i in ids.items()}, time.time()


end = time.time() + float(sys.argv[1])
strikes = 0
cpu0, used0, at0 = sample()
print("time busy% steal% be% db% be_MB db_MB avail_MB prod_health_ms", flush=True)
while time.time() < end:
    time.sleep(2)
    health = prod_health_ms()
    cpu1, used1, at1 = sample()
    spent = [b - a for a, b in zip(cpu0, cpu1)]
    total = sum(spent) or 1
    share = {n: round(100 * (used1[n] - used0[n]) / 1e6 / (at1 - at0)) for n in ids}
    free = available_mb()
    print(
        time.strftime("%H:%M:%S"),
        round(100 * (total - spent[3] - spent[4]) / total),
        round(100 * spent[7] / total),
        share["bench-be"], share["bench-db"],
        memory(ids["bench-be"]), memory(ids["bench-db"]),
        free,
        "FAIL" if health is None else round(health),
        flush=True,
    )
    cpu0, used0, at0 = cpu1, used1, at1
    strikes = strikes + 1 if health is None or health > 3000 else 0
    if strikes >= 3 or free < 250:
        sh("docker pause bench-be")
        print("GUARD: paused bench-be to protect prod (docker unpause bench-be)", flush=True)
        break
