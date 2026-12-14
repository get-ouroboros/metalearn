// Example "vm" terminal exercises a developer can spawn from the Tutor pane's composer (`/demo git|k3s|cluster`) to try the
// VM provisioning without waiting for the tutor to show one. They are ordinary exercise widgets (shown through the
// store, like the tutor's show_exercise), marked as demos in the title. Setup and verify run as root; on a multi-node
// exercise on every node, so the verify script acts on the first node only.

import type { Demo, ExercisePayload } from "@get-ouroboros/metalearn-protocol";

export { DEMOS, isDemo, type Demo } from "@get-ouroboros/metalearn-protocol";

type Spec = Omit<ExercisePayload, "kind" | "check" | "subskillIds" | "format" | "environment"> & { answerKey: string };

const SPECS: Record<Demo, Spec> = {
	git: {
		title: "Demo: git",
		intro: "This is a demo exercise, spawned by `/demo git` to try the VM with the git feature. It is not part of the course.",
		task: "In `/home/user/demo` the `main` branch has a few commits, and the branch `feature` has one more. Merge `feature` into `main`, with a merge commit (`git merge --no-ff feature`), then check the result with `git log --oneline --graph`.",
		hint: "`cd demo`, make sure you are on `main` (`git branch`), then `git merge --no-ff feature`.",
		vmFeatures: ["git"],
		setup: `D=/home/user/demo
[ -d "$D/.git" ] && exit 0
ml-git repo "$D" 2
sudo -u user env HOME=/home/user git -C "$D" switch -q -c feature
ml-git commit "$D" "Add the feature note" feature.txt "A note from the feature branch"
sudo -u user env HOME=/home/user git -C "$D" switch -q main
ml-git commit "$D" "Update the main notes" notes.txt "A later line on main"
`,
		verify: `D=/home/user/demo
export GIT_PAGER=cat
cd "$D" || exit 1
echo "branch: $(git rev-parse --abbrev-ref HEAD)"
echo "status:"; git status --short
echo "graph:"; git log --oneline --graph --all
echo "parents of HEAD: $(git show -s --format=%P HEAD | wc -w)"
[ -f feature.txt ] && echo "feature.txt is on this branch" || echo "feature.txt is missing"
`,
		answerKey: "On main, `git merge --no-ff feature`: HEAD is a merge commit with two parents, on main, the working tree is clean and feature.txt exists.",
	},
	k3s: {
		title: "Demo: k3s",
		intro: "This is a demo exercise, spawned by `/demo k3s` to try the VM with the k3s feature. It is not part of the course. The first boot takes a few minutes.",
		task: "Create a Deployment named `web` that runs the `nginx` image with 2 replicas, and wait until it is available (`kubectl rollout status deploy/web`). Then list its pods with `kubectl get pods -o wide`.",
		hint: "`kubectl create deployment web --image=nginx --replicas=2`",
		vmFeatures: ["k3s"],
		setup: "kubectl wait --for=condition=Ready node --all --timeout=120s\n",
		verify: `kubectl get deploy web -o jsonpath='image={.spec.template.spec.containers[0].image} replicas={.spec.replicas} ready={.status.readyReplicas}{"\\n"}' 2>&1
kubectl get pods -o wide 2>&1
`,
		answerKey: "kubectl create deployment web --image=nginx --replicas=2: the verify output shows image=nginx, replicas=2, ready=2.",
	},
	cluster: {
		title: "Demo: cluster",
		intro: "This is a demo exercise, spawned by `/demo cluster` to try a multi-node VM with the k3s feature (control is the server, worker joins it). It is not part of the course. Booting takes several minutes.",
		task: "Run a pod named `probe` (image `busybox:1.37`, command `sleep 3600`) on the node `worker`, using a `nodeName` or `nodeSelector` in its spec (`kubectl run` has no flag for that, so write a manifest with `kubectl apply -f`). Check with `kubectl get pod probe -o wide` that it runs on `worker`.",
		hint: "Under `spec:` add `nodeName: worker`, or a `nodeSelector` with `kubernetes.io/hostname: worker`.",
		vmFeatures: ["k3s"],
		vmNodes: ["control", "worker"],
		setup: "kubectl wait --for=condition=Ready node --all --timeout=240s\n",
		verify: `[ "$ML_NODE" = control ] || exit 0
kubectl get nodes 2>&1
kubectl get pod probe -o wide 2>&1
kubectl get pod probe -o jsonpath='phase={.status.phase} node={.spec.nodeName}{"\\n"}' 2>&1
`,
		answerKey: "A pod probe with nodeName or nodeSelector worker: the verify output (from control) shows node=worker, and phase Running.",
	},
};

/** The exercise a demo shows, testing `subskillIds` (a widget needs at least one subskill of the course) and its answer key. */
export function demoExercise(demo: Demo, subskillIds: string[]): { payload: ExercisePayload; answerKey: Record<string, string> } {
	const { answerKey, ...spec } = SPECS[demo];
	return { payload: { kind: "exercise", check: "probe", format: "terminal", environment: "vm", subskillIds, ...spec }, answerKey: { answer: answerKey } };
}
