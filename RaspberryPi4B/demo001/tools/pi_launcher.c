#include <unistd.h>

int main(void)
{
    if (chdir("/home/pan/demo001") != 0) {
        return 1;
    }
    execl("/bin/bash", "bash", "/home/pan/demo001/start.sh", (char *)0);
    return 127;
}
